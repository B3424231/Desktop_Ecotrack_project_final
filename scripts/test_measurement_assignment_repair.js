'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {PGlite}=require('@electric-sql/pglite');
const sql=fs.readFileSync(path.join(__dirname,'../supabase/repairs/recover_verified_retired_measurements.sql'),'utf8');
(async()=>{
 const db=new PGlite();
 try{
  await db.exec("CREATE SCHEMA ecotrack_private; CREATE TABLE public.nodes(id text PRIMARY KEY,admin_verified_at timestamptz,deployment_saved_at timestamptz); CREATE TABLE ecotrack_private.device_credentials(device_id text PRIMARY KEY,node_id text NOT NULL); CREATE TABLE ecotrack_private.measurement_assignment_recovery(device_id text,previous_node_id text,current_node_id text,expires_at timestamptz,PRIMARY KEY(device_id,previous_node_id),CHECK(previous_node_id<>current_node_id)); INSERT INTO public.nodes VALUES('active-one',now(),now()),('active-two',now(),now()),('unfinished',NULL,NULL),('another-live-assignment',now(),now()); INSERT INTO ecotrack_private.device_credentials VALUES('fixture-one','active-one'),('fixture-two','active-two'),('fixture-unfinished','unfinished');");
  const repair=async pairs=>(await db.query(sql,[JSON.stringify(pairs)])).rows;
  const pair=(device_id,previous_node_id)=>({device_id,previous_node_id});
  const valid=[pair('fixture-one','retired-one'),pair('fixture-two','retired-two')];
  const first=await repair(valid);assert.equal(first.length,2);
  assert.equal(first.find(r=>r.device_id==='fixture-one').current_node_id,'active-one');
  assert.equal(first.find(r=>r.device_id==='fixture-two').current_node_id,'active-two');
  const expires=Date.parse(first[0].expires_at);
  assert.ok(expires>Date.now()+23*3600*1000 && expires<Date.now()+25*3600*1000);
  assert.equal((await repair(valid)).length,2);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM ecotrack_private.measurement_assignment_recovery')).rows[0].n,2);
  for(const invalid of [pair('fixture-one','another-live-assignment'),pair('fixture-unfinished','old-unfinished'),pair('unregistered','retired-unknown'),pair('fixture-one','active-one')]){
   assert.equal((await repair([invalid])).length,0);
  }
  assert.equal((await repair([pair('fixture-one','second-retired'),pair('unregistered','retired-unknown')])).length,0);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM ecotrack_private.measurement_assignment_recovery WHERE previous_node_id='second-retired'")).rows[0].n,0);
  await db.exec("INSERT INTO public.nodes VALUES('replacement',now(),now()); UPDATE ecotrack_private.device_credentials SET node_id='replacement' WHERE device_id='fixture-one';");
  assert.equal((await repair([valid[0]]))[0].current_node_id,'replacement');
  console.log('PASS verified recovery: retired registrations only, completed setup, bounded expiry, idempotency, all-or-nothing validation, and current credential lookup (isolated PostgreSQL).');
 }finally{await db.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});

