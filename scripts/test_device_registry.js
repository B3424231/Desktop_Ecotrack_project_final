'use strict';
// In-memory helpers and service fixtures. No real records, network, or hardware.
const {test} = require('node:test');
const assert = require('node:assert/strict'), fs = require('node:fs');
const registry = require('../public/js/device-registry');
test('connection states keep sleeping and missing feedback distinct from offline', () => {
  for (const [value, expected] of [['Connected','online'],['offline','offline'],['Sleeping','sleeping'],[null,'unknown'],['pending','unknown']])
    assert.equal(registry.status({status:value}), expected);
});
test('assignment matching never links missing IDs or overrides a different database controller', () => {
  const node = {node_id:'transport',db_id:'database'};
  const profiles = [{id:'a'}, {id:'b',node_id:'transport'}, {id:'c',controller_node_id:'database'},
    {id:'d',node_id:'transport',controller_node_id:'different'}, {id:'e',node_id:'database'}];
  assert.deepEqual(registry.attached(node, profiles).map(ac=>ac.id), ['b','c','e']);
  assert.deepEqual(registry.attached({}, profiles), []);
});
test('search covers assigned ACs and network values and combines with status filters', () => {
  const node = {node_id:'device',wifi_ssid:'Office Wi-Fi',status:'Sleeping'};
  const acs = [{controller_node_id:'unrelated',name:'Unrelated AC'}, {node_id:'device',name:'Meeting room AC'}];
  assert(registry.matches(node,acs,'meeting','sleeping'));
  assert(registry.matches(node,acs,'OFFICE','all'));
  assert(!registry.matches(node,acs,'meeting','online'));
  assert(!registry.matches(node,acs,'unrelated','all'));
});
test('timestamps show age and full date, while absent or invalid feedback stays unavailable', () => {
  const now=Date.parse('2026-11-13T12:00:00Z');
  assert.equal(registry.lastSeen('2026-11-11T12:00:00Z',now).label,'2d ago');
  assert.match(registry.lastSeen('2026-11-11T12:00:00Z',now).detail,/2026/);
  for(const value of [null,'','bad']) assert.equal(registry.lastSeen(value,now).label,'Not reported');
  assert.equal(registry.lastSeen('2026-11-14T12:00:00Z',now).detail,'Device clock is ahead');
  for(const value of [null,undefined,'',' ','NaN']) assert.equal(registry.signal(value),null);
  assert.equal(registry.signal('-62'),-62);
});
function serviceFixture() {
  const source=fs.readFileSync(require('node:path').join(__dirname,'test_page_connections.js'),'utf8');
  const setup=source.slice(0,source.indexOf('async function run(){'));
  return new Function('require','__dirname',setup+
    '\nreturn {makePage,db,writes,setFailure:value=>failure=value};')(require,__dirname);
}
test('registry exposes refresh failures while preserving previously loaded records', async () => {
  const f=serviceFixture(), app=f.makePage('registry-status'), service=app.system;
  await service.syncWithDatabase();
  assert.equal(service.getRegistrySyncState().status,'ready');
  const before=JSON.stringify(service.NodeService.getNodes());
  f.setFailure({table:'nodes',message:'fixture read unavailable'});
  await service.syncWithDatabase();
  assert.equal(service.getRegistrySyncState().status,'error');
  assert.equal(JSON.stringify(service.NodeService.getNodes()),before);
});
test('removing a controller retains all linked AC profiles, IDs, protocol, and history references', async () => {
  const f=serviceFixture(), app=f.makePage('registry-delete');
  f.db.aircons.push({...f.db.aircons[0],id:'auto-ac',asset_tag:'AC-esp32s3-001122334455'});
  await app.system.syncWithDatabase();
  const node=app.system.NodeService.getNodes()[0], before=f.db.aircons.map(ac=>({...ac}));
  await app.system.NodeService.deleteDevice(node.node_id,{unassignLinked:true,preserveLinked:true});
  assert.equal(f.db.nodes.length,0);
  assert.equal(f.db.aircons.length,2);
  for(const old of before) {
    const saved=f.db.aircons.find(ac=>ac.id===old.id);
    assert(saved); assert.equal(saved.node_id,null); assert.equal(saved.controller_node_id,null);
    assert.equal(saved.protocol_name,old.protocol_name);assert.equal(saved.asset_tag,old.asset_tag);
  }
  assert(!f.writes.some(write=>write.table==='aircons'&&write.operation==='delete'));
  assert.equal(app.system.AirconProfileManager.getAll().length,2);
});
test('failed AC unlinking stops controller deletion and leaves the local registry intact', async () => {
  const f=serviceFixture(), app=f.makePage('registry-delete-failure');
  await app.system.syncWithDatabase();
  const node=app.system.NodeService.getNodes()[0], before=JSON.stringify(app.system.NodeService.getNodes());
  f.setFailure({table:'aircons',operation:'update',message:'Unlink denied'});
  await assert.rejects(app.system.NodeService.deleteDevice(node.node_id,{unassignLinked:true,preserveLinked:true}),/Unlink denied/);
  assert.equal(f.db.nodes.length,1);assert.equal(f.db.aircons[0].controller_node_id,'db-node');
  assert.equal(JSON.stringify(app.system.NodeService.getNodes()),before);
  assert(!f.writes.some(write=>write.table==='nodes'&&write.operation==='delete'));
});
