'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');

async function main() {
  const db = new PGlite();
  try {
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA ecotrack_private;
      CREATE TABLE public.nodes(id text PRIMARY KEY,name text,room_id text,monitor_aircon_id text,aircon_type text);
      CREATE TABLE public.aircons(id text PRIMARY KEY,controller_node_id text,node_id text,aircon_type text);
      CREATE TABLE public.ecotrack_device_state(node_id text PRIMARY KEY,device_id text,last_seen timestamptz,latest_ir jsonb,rssi integer);
      CREATE TABLE public.ecotrack_device_commands(id uuid PRIMARY KEY,node_id text,kind text,status text,payload jsonb,
        result jsonb,acknowledged_at timestamptz,finished_at timestamptz);
      CREATE FUNCTION ecotrack_private.analytics_state_time(value text)
      RETURNS timestamptz LANGUAGE sql AS 'SELECT coalesce(value::timestamptz,''1970-01-01''::timestamptz)';
      INSERT INTO nodes VALUES('node-1','Room 1 AC','room-1','ac-1','Split Type');
      INSERT INTO aircons VALUES('ac-1','node-1',NULL,'Split Type');`);
    const seen = new Date(Date.now() - 5000).toISOString();
    const boot = new Date(seen).getTime();
    const rx = { protocol:'TCL112AC', frame_kind:'full_state', raw_count:227, hex:'0xAB',
      state:{power:'on',temp:26,fan:'low',mode:'cool'}, boot_count:100, sequence:1,
      received_at:seen, captured_at_epoch_ms:boot };
    await db.query("INSERT INTO ecotrack_device_state(node_id,device_id,last_seen,latest_ir) VALUES ('node-1','esp32s3-001122334455',$1,$2::jsonb)", [seen, JSON.stringify(rx)]);
    await db.exec(fs.readFileSync('supabase/migrations/20261111182300_stage_ac_ir_events_for_desktop.sql','utf8'));
    await db.exec(fs.readFileSync('supabase/migrations/20261112005711_record_ac_event_connectivity.sql','utf8'));
    const events = async () => (await db.query('SELECT * FROM ecotrack_ac_device_events ORDER BY observed_at,id')).rows;
    let rows = await events();
    assert.equal(rows.length,1);
    assert.equal(rows[0].event_type,'IR_RX');
    assert.equal(new Date(rows[0].observed_at).toISOString(),seen);
    assert.equal(rows[0].detail.state.temp,26);
    assert.equal(rows[0].detail.rssi_dbm,undefined,'Historical RSSI cannot come from the current heartbeat');
    await db.query("UPDATE ecotrack_device_state SET last_seen=now(),rssi=-60,latest_ir=$1::jsonb", [JSON.stringify(rx)]);
    assert.equal((await events()).length,1,'A heartbeat or replay cannot fabricate another received event');

    const commandId = '8bac8491-1e69-4332-a8fd-2c41d88d8f42';
    const payload = {aircon_id:'ac-1',protocol:'TCL112AC',state:{power:'on',temp:26,mode:'cool',fan:'low'}};
    await db.query("INSERT INTO ecotrack_device_commands VALUES ($1,'node-1','ac_intent','queued',$2::jsonb,NULL,NULL,NULL)", [commandId,JSON.stringify(payload)]);
    assert.equal((await events()).length,1,'A queued request is not a transmitted event');
    const receipt = {success:true,delivery_status:'transmitted',command_id:commandId,aircon_id:'ac-1',protocol:'TCL112AC',state:payload.state};
    await db.exec('BEGIN');
    await db.query("UPDATE ecotrack_device_commands SET status='completed',acknowledged_at=now(),result=$2::jsonb WHERE id=$1", [commandId,JSON.stringify(receipt)]);
    await db.query('UPDATE ecotrack_device_state SET last_seen=now(),rssi=-71,latest_ir=latest_ir');
    await db.exec('COMMIT');
    rows = await events();
    assert.equal(rows.length,2);
    const tx = rows.find(r => r.event_type==='IR_TX');
    assert.equal(tx.detail.status,'transmitted');
    assert.equal(tx.detail.command_id,commandId);
    assert.equal(tx.detail.state.temp,26);
    assert.equal(tx.detail.state.fan,'low');
    assert.equal(tx.detail.code,undefined,'Firmware does not return a raw transmit code for this command');
    assert.equal(tx.detail.ac_on,undefined,'A transmit receipt is not a physical AC confirmation');
    assert.equal(tx.detail.rssi_dbm,-71);
    assert.equal(tx.detail.connection_status,'online');
    assert.equal(new Date(tx.detail.connection_observed_at).getTime(),new Date(tx.observed_at).getTime());
    await db.query('UPDATE ecotrack_device_state SET last_seen=now(),rssi=-42,latest_ir=latest_ir');
    assert.equal((await events()).find(r=>r.id===tx.id).detail.rssi_dbm,-71,'Later heartbeats cannot rewrite recorded signal');
    assert.equal((await events())[0].detail.rssi_dbm,undefined,'A later heartbeat does not backfill old events');

    const secondRx={...rx,sequence:3,captured_at_epoch_ms:boot-60000};
    await db.query("UPDATE ecotrack_device_state SET last_seen=now(),rssi=-63,latest_ir=$1::jsonb || jsonb_build_object('received_at',now())", [JSON.stringify(secondRx)]);
    const captured=(await events()).find(r=>r.detail.rssi_dbm===-63);
    assert(captured,'New receive reports preserve real signal');
    assert.equal(captured.detail.connection_status,'online');
    assert(new Date(captured.detail.connection_observed_at)>new Date(captured.observed_at),'Buffered capture time and network-report time stay separate');

    await db.query("UPDATE ecotrack_device_state SET last_seen=now(),rssi=-200,latest_ir=$1::jsonb || jsonb_build_object('sequence',4,'received_at',now())", [JSON.stringify(secondRx)]);
    const invalid=(await events()).find(r=>r.detail.connection_observed_at && !r.detail.rssi_dbm);
    assert(invalid,'Missing or invalid RSSI stays unavailable');
    assert.equal(invalid.detail.connection_status,'online');

    const failed = '5f12633e-f5af-4f35-a544-e296a40a9b45';
    await db.query("INSERT INTO ecotrack_device_commands VALUES ($1,'node-1','ac_intent','failed',$2::jsonb,$3::jsonb,NULL,now())",
      [failed,JSON.stringify(payload),JSON.stringify({success:false,error:'Unsupported model'})]);
    assert.equal((await events()).find(r=>r.id==='tx-'+failed).detail.error,'Unsupported model');
    const learned = '78da1dc5-b72d-4736-8212-179b146c56b5';
    await db.query("INSERT INTO ecotrack_device_commands VALUES ($1,'node-1','learn_ir','completed','{}',$2::jsonb,now(),now())",
      [learned,JSON.stringify({success:true,protocol:'UNKNOWN',raw_data:'150,300,450',boot_count:100,sequence:2})]);
    const unknown = (await events()).find(r=>r.detail.protocol==='UNKNOWN');
    assert.equal(unknown.detail.status,'undecoded');
    assert.equal(unknown.detail.state,undefined);
    assert.equal(unknown.detail.code,'150,300,450');

    for (const role of ['anon','authenticated']) {
      await db.exec('SET ROLE '+role);
      await assert.rejects(db.query('SELECT * FROM public.ecotrack_ac_device_events'), /permission denied/);
      await db.exec('RESET ROLE');
    }
    await db.exec('SET ROLE service_role');
    assert.equal((await events()).length,6);
    await db.query('DELETE FROM public.ecotrack_ac_device_events WHERE id=$1',[tx.id]);
    assert.equal((await events()).length,5);
    console.log('PASS: genuine TX/RX staging, original timestamps, nonduplicated events, unknown capture, recorded network context, historical signal preservation and service-only archive handoff.');
  } finally {
    await db.close();
  }
}
main().catch(error => { console.error(error); process.exitCode=1; });
