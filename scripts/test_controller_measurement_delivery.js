'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {PGlite}=require('@electric-sql/pglite');
const root=path.resolve(__dirname,'..'),load=file=>fs.readFileSync(path.join(root,file),'utf8').replace(/^\uFEFF/,'');
(async()=>{
 const db=new PGlite();
 try {
  await db.exec(load('scripts/test_cloud_hardware_database.js').match(/await db.exec\(\x60([\s\S]*?)\x60\);/)[1]);
  await db.exec(load('supabase_cloud_hardware_migration.sql'));
  await db.exec(load('supabase_ac_recording_migration.sql'));
  await db.exec("ALTER TABLE nodes ADD COLUMN device_mode text DEFAULT 'controller',ADD COLUMN monitor_aircon_id text; ALTER TABLE telemetry ADD COLUMN observed_at timestamptz,ADD COLUMN boot_id text,ADD COLUMN sequence bigint,ADD COLUMN rotation_rpm double precision,ADD COLUMN rotation_quality text;");
  await db.exec(load('scripts/fixtures/monitoring-control-snapshot.sql'));
  await db.exec("CREATE TRIGGER ecotrack_telemetry_control_snapshot BEFORE INSERT ON telemetry FOR EACH ROW EXECUTE FUNCTION public.ecotrack_snapshot_aircon_control();");
  await db.exec(load('supabase/migrations/202610240002_preserve_monitoring_measurements.sql'));
  await db.exec(load('supabase/migrations/20261109110749_record_monitoring_ac_settings.sql'));
  await db.exec(load('supabase/migrations/202610230001_measurement_outbox.sql'));
  await db.exec(load('supabase/migrations/20261110142000_record_no_rpm_device_readings.sql'));
  await db.exec(load('supabase/migrations/20261112012000_record_controller_measurements.sql'));
  await db.exec("INSERT INTO nodes(id,name,device_mode) VALUES('controller','Fixture controller','controller'); INSERT INTO aircons(id,node_id,controller_node_id,desired_state,commanded_at) VALUES('fixture-ac','controller','controller','{\"power\":\"off\",\"mode\":\"cool\",\"temp\":26,\"fan\":\"auto\"}','2020-01-01T00:00:00Z'); INSERT INTO ecotrack_private.device_credentials(device_id,node_id,token_hash) VALUES('esp32s3-a1b2c3d4e5f6','controller',sha256(convert_to(repeat('a',64),'UTF8')));");
  let sequence=0;
  const insert=async fields=>{
   const seq=++sequence,boot='esp32s3-a1b2c3d4e5f6-1';
   const sample={id:'cloud_'+boot+'-'+seq,node_id:'controller',boot_id:boot,sequence:seq,observed_at:'2020-01-02T00:00:00Z',created:'2020-01-02T00:00:00Z',interval_seconds:5,status:'online',battery:3.9,rssi:-65,temperature:null,rotation_rpm:null,rotation_quality:'missing',ac_on:null,...fields};
   return (await db.query('INSERT INTO telemetry('+Object.keys(sample).join(',')+') VALUES('+Object.keys(sample).map((_,i)=>'$'+(i+1)).join(',')+') RETURNING *',Object.values(sample))).rows;
  };
  const row=(await insert({}))[0];
  assert.ok(row,'Actual controller battery/RSSI must survive a requested OFF state');
  assert.equal(row.aircon_id,'fixture-ac');assert.equal(row.ac_on,null);
  assert.equal(row.control_snapshot.desired_state.temp,26);
  assert.equal(row.control_snapshot.desired_state.power,'off');
  assert.equal((await insert({ac_on:false}))[0].ac_on,false);
  assert.equal((await insert({battery:null,rssi:null})).length,0,'No invented heartbeat-only measurement');
  assert.equal((await insert({id:'unverified',boot_id:'unverified-boot'})).length,0,'Controller samples require exact device/report identity');
  await db.exec("UPDATE aircons SET commanded_at='2021-01-01T00:00:00Z'");
  const earlier=(await insert({}))[0];assert.ok(earlier);assert.equal(earlier.control_snapshot,null,'No future settings in historical data');
  await db.exec("INSERT INTO aircons(id,node_id,controller_node_id) VALUES('ambiguous','controller','controller')");
  assert.equal((await insert({})).length,0,'Do not guess among multiple AC assignments');
  console.log('PASS controller recording: genuine reports survive OFF, snapshots use original times, feedback stays unknown/false, and invalid/ambiguous reports remain rejected.');
 }finally{await db.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});

