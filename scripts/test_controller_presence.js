
'use strict';
// Use the real desktop connection engine with the existing in-memory Supabase fixtures.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const fixture = fs.readFileSync(path.join(__dirname, 'test_page_connections.js'), 'utf8');
const harness = fixture.slice(0, fixture.indexOf('async function run(){'));
const scenario = `
(async () => {
  const app = makePage('control.html');
  let now = Date.now();
  app.context.Date = class extends Date { static now() { return now; } };
  const heartbeat = { ...db.ecotrack_device_state[0],
    last_seen: new Date(now).toISOString(), firmware_version: 'cloud-ir-device-2.11-latched-battery' };
  db.ecotrack_device_state[0] = heartbeat;
  for (const ready of app.listeners.get('supabase:ready')) ready();
  await app.system.syncWithDatabase();
  await new Promise(resolve => setTimeout(resolve, 0));
  const tick = [...app.intervals.values()].find(timer => timer.ms === 1000);
  assert(tick, 'A local presence timer is installed');
  assert.equal(app.system.NodeService.getNode(deviceId).status, 'Connected');
  const readsBeforeExpiry = reads.length;
  now += 15001;
  tick.fn();
  assert.equal(app.system.NodeService.getNode(deviceId).status, 'Offline');
  assert.equal(app.system.AirconProfileManager.getById(asset).status, 'offline');
  assert.equal(reads.length, readsBeforeExpiry, 'Expiry does not require a database request');
  app.system.receiveHardwareEvent({ eventType: 'UPDATE', new: { ...heartbeat, last_seen: new Date(now).toISOString() } });
  assert.equal(app.system.NodeService.getNode(deviceId).status, 'Connected');
  assert.equal(app.system.AirconProfileManager.getById(asset).status, 'online');
  console.log('PASS current firmware expires locally and reconnects on its next heartbeat');
})()
`;
vm.runInNewContext(harness + scenario, {
  require, __dirname, process, console, setTimeout, clearTimeout,
  setInterval, clearInterval, structuredClone, URLSearchParams, TextEncoder, TextDecoder, performance
}, { filename: 'controller-presence-fixture.js' }).catch(error => {
  console.error(error);
  process.exitCode = 1;
});

