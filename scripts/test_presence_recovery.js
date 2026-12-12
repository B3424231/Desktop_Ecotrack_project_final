'use strict';
// In-memory cloud fixtures only; no hardware, credentials, or live data.
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const fixture = fs.readFileSync(path.join(__dirname,'test_page_connections.js'),'utf8');
const harness = fixture.slice(0,fixture.indexOf('async function run(){'));
const scenario = `
(async () => {
  const app = makePage('nodes.html');
  let now = Date.now(); app.context.Date = class extends Date {static now(){return now;}};
  const fresh = (id='db-node',device=deviceId) => ({...db.ecotrack_device_state[0],node_id:id,device_id:device,last_seen:new Date(now).toISOString(),firmware_version:'cloud-ir-device-2.14-ir-detection'});
  const secondId='esp32s3-aabbccddeeff';
  db.nodes.push({...db.nodes[0],id:'second-node',name:secondId});
  db.ecotrack_device_state = [{...fresh(),last_seen:new Date(now-60000).toISOString()},fresh('second-node',secondId)];
  for(const ready of app.listeners.get('supabase:ready')) ready();
  await app.system.syncWithDatabase(); await new Promise(resolve=>setTimeout(resolve,0));
  const poll = [...app.intervals.values()].find(timer=>timer.ms===2000);
  assert(poll,'Device status has an independent two-second recovery poll');
  assert.equal(app.system.NodeService.getNode(deviceId).status,'Offline');
  // A different controller keeps realtime active while this controller's event is lost.
  now += 1; app.system.receiveHardwareEvent({eventType:'UPDATE',new:fresh('second-node',secondId)});
  db.ecotrack_device_state[0] = fresh(); reads.length = 0;
  await poll.fn();
  assert.equal(app.system.NodeService.getNode(deviceId).status,'Connected');
  assert.equal(app.system.AirconProfileManager.getById(asset).status,'online');
  assert(reads.length > 0); assert(reads.every(table=>table==='ecotrack_device_state'));
  assert.equal(writes.length,0);
  console.log('PASS missed heartbeats recover in the status poll while another device keeps realtime active');

  now += 16001;
  [...app.intervals.values()].find(timer=>timer.ms===1000).fn();
  assert.equal(app.system.NodeService.getNode(deviceId).status,'Offline');
  const oldFrom = sb.from; let release;
  sb.from = table => table==='aircons' ? {select(){return this;},then(resolve){return new Promise(done=>{release=()=>done(resolve({data:copy(db.aircons),error:null}));});}} : oldFrom(table);
  const slow = app.system.syncWithDatabase(true);
  while(!release) await new Promise(resolve=>setTimeout(resolve,0));
  now += 1; db.ecotrack_device_state[0] = fresh();
  await poll.fn();
  assert.equal(app.system.NodeService.getNode(deviceId).status,'Connected','A slow metadata read cannot block live presence');
  release(); await slow; sb.from=oldFrom;
  assert.equal(app.system.NodeService.getNode(deviceId).status,'Connected');
  console.log('PASS a slow AC metadata read cannot delay status recovery');

  const originalList = app.window.EcoTrackHardwareCloud.listStatus; let resolveRead, calls=0;
  now += 16001;
  app.window.EcoTrackHardwareCloud.listStatus = () => {calls++;return new Promise(resolve=>resolveRead=resolve);};
  const first=poll.fn(), second=poll.fn();
  await new Promise(resolve=>setTimeout(resolve,0)); assert.equal(calls,1,'Overlapping status polls share one read');
  resolveRead([fresh(),fresh('second-node',secondId)]); await Promise.all([first,second]);
  app.window.EcoTrackHardwareCloud.listStatus=originalList;
  reads.length=0; app.doc.visibilityState='hidden'; await poll.fn(); assert.equal(reads.length,0);
  for(const unload of app.listeners.get('beforeunload')) unload();
  assert.equal(app.intervals.size,0);
  console.log('PASS status recovery deduplicates reads, pauses for hidden pages, and clears timers on unload');
})().catch(error=>{console.error(error);process.exitCode=1;});
`;
vm.runInNewContext(harness+scenario,{require,__dirname,process,console,setTimeout,clearTimeout,setInterval,clearInterval,structuredClone,URLSearchParams,TextEncoder,TextDecoder,performance},{filename:'presence-recovery-fixture.js'});
