'use strict';
// Reuse the existing isolated registration fixture; no Bluetooth or network calls.
const fs = require('node:fs'), vm = require('node:vm');
const fixture = fs.readFileSync('scripts/test_registration_progress.js', 'utf8');
const harness = fixture.slice(0, fixture.indexOf('async function main(){'));
const scenario = `
(async () => {
  function setup() {
    const app = harness(), timers = new Map(); let id = 0;
    app.context.setTimeout = (fn, ms) => { timers.set(++id, {fn, ms}); return id; };
    app.context.clearTimeout = key => timers.delete(key);
    app.timers = timers;
    app.poll = async () => {
      const entry = [...timers].find(([, timer]) => timer.ms === 2000);
      assert(entry, 'Pending confirmation schedules an automatic check');
      timers.delete(entry[0]); await entry[1].fn(); await settle();
    };
    return app;
  }
  const live = () => ({device_id:deviceId,wifi_status:'connected',wifi_ssid:'Fixture network',ip_address:'10.0.0.4',capabilities:{ir_receiver:true}});
  let wifiSetup = setup();
  wifiSetup.window.EcoTrackHardwareCloud.registrationStatus = async () => ({state:'waiting',node:{id:'n1'}});
  vm.runInContext('wifiConfirmedFor=null;existingWifiInfo=null;',wifiSetup.context);
  await wifiSetup.context.refreshRegistrationStatus({...live(),wifi_status:'unconfigured'});
  assert.equal(wifiSetup.timers.size,0,'Confirmation does not interrupt unfinished Wi-Fi setup');
  wifiSetup.context.acceptExistingWifi(live());
  assert.equal(wifiSetup.timers.size,1,'A confirmed Wi-Fi connection starts pending cloud checks');
  console.log('PASS automatic confirmation starts only after Wi-Fi is verified');

  let app = setup(), statusCalls = 0, bluetoothReads = 0;
  app.window.EcoTrackHardwareCloud.reconnect = async () => {bluetoothReads++;throw Error('Pending cloud checks must not use Bluetooth');};
  app.window.EcoTrackHardwareCloud.registrationStatus = async info => {statusCalls++; return {state:'waiting',node:{id:'n1'},info};};
  await app.context.refreshRegistrationStatus(live());
  assert.equal(app.get('registrationCloudStatus').dataset.state, 'waiting');
  assert.equal(app.get('saveNodeBtn').disabled, true, 'A pending cloud connection cannot be saved as verified');
  assert.match(app.get('registrationCloudMessage').textContent, /automatic/i);
  await app.poll();
  assert.equal(statusCalls, 2, 'A still-pending device is checked again without a click');
  assert.equal(bluetoothReads, 0, 'Step 3 cloud polling never reconnects or reads Bluetooth');
  app.window.EcoTrackHardwareCloud.registrationStatus = async info => ({...registration(),state:'reuse',info});
  await app.poll();
  assert.equal(app.get('registrationCloudStatus').dataset.state, 'connected');
  assert.equal(app.get('saveNodeBtn').disabled, false);
  assert.equal(app.timers.size, 0, 'Checking stops when a real cloud heartbeat is confirmed');
  assert.equal(app.get('nodeFormName').value, 'Receiver lab');
  assert.equal(app.get('registrationAcName').value, 'Receiver AC');
  assert.equal(app.calls.length, 0); assert.equal(app.saved.length, 0);
  console.log('PASS pending registration recovers automatically, preserves the draft, and never saves automatically');

  app = setup();
  app.window.EcoTrackHardwareCloud.registrationStatus = async () => ({state:'waiting',node:{id:'n1'}});
  await app.context.refreshRegistrationStatus(live());
  app.window.EcoTrackHardwareCloud.registrationStatus = async () => ({state:'refresh',node:{id:'n1'}});
  app.context.acceptExistingWifi(live());
  app.get('nodeFormPassword').value = '';app.get('registrationWifiPassword').value = '';
  await app.poll();
  assert.equal(app.get('registrationCredentialsWrap').hidden, false);
  assert.equal(app.get('saveNodeBtn').disabled, true);
  assert.equal(app.timers.size, 0); assert.equal(app.calls.length, 0);
  console.log('PASS a fresh authentication failure exposes credential recovery instead of waiting forever');

  app = setup();
  app.window.EcoTrackHardwareCloud.registrationStatus = async () => ({state:'waiting',node:{id:'n1'}});
  await app.context.refreshRegistrationStatus(live());
  app.context.closeModal();
  assert.equal(app.timers.size, 0, 'Closing the wizard cancels its pending check');
  assert.equal(app.get('nodeModal').classList.contains('hidden'), true);

  app = setup();
  app.window.EcoTrackHardwareCloud.registrationStatus = async () => ({state:'waiting',node:{id:'n1'}});
  await app.context.refreshRegistrationStatus(live());
  const late = deferred(); app.window.EcoTrackHardwareCloud.registrationStatus = () => late.promise;
  const pending = app.poll(); await settle(); app.context.closeModal();
  late.resolve({...registration(),state:'reuse'}); await pending;
  assert.equal(app.get('nodeFormIp').value, '10.0.0.4');
  assert.equal(app.timers.size, 0); assert.equal(app.calls.length, 0);
  console.log('PASS closing the wizard cancels checks and ignores a late device reply');

  app = setup();
  app.window.EcoTrackHardwareCloud.registrationStatus = async () => ({state:'waiting',node:{id:'n1'}});
  await app.context.refreshRegistrationStatus(live());
  let reads = 0;
  app.window.EcoTrackHardwareCloud.reconnect = async () => {reads++; return live();};
  vm.runInContext('remoteCapture.register.busy=true;', app.context);
  await app.poll(); assert.equal(reads, 0);
  vm.runInContext('remoteCapture.register.busy=false;', app.context);
  vm.runInContext("registrationBluetoothLive=false;setRegistrationCloudStatus('bluetooth');",app.context);
  assert.equal(app.get('registrationCloudStatus').dataset.state, 'bluetooth');
  assert.equal(app.timers.size, 0);
  console.log('PASS automatic checks wait for remote capture and stop on Bluetooth disconnect');

  app = setup();
  app.window.EcoTrackHardwareCloud.registrationStatus = async () => ({state:'waiting',node:{id:'n1'}});
  await app.submit();
  assert.equal(app.get('registrationCloudStatus').dataset.state, 'waiting');
  assert.equal(app.get('saveNodeBtn').disabled, true);
  assert.equal(app.calls.length, 0); assert.equal(app.writes.length, 0);
  assert(app.timers.size > 0, 'A pending save resumes confirmation checks');
  console.log('PASS Save cannot bypass cloud confirmation or create records while waiting');
})().catch(error => {console.error(error);process.exitCode=1;});
`;
vm.runInNewContext(harness + scenario, {require,process,console,TextEncoder,structuredClone}, {filename:'registration-confirmation-fixture.js'});
