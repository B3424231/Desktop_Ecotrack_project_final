'use strict';
// Actual registration handlers with isolated BLE/cloud fixtures only.
const fs = require('node:fs'), vm = require('node:vm');
const source = fs.readFileSync('scripts/test_registration_progress.js', 'utf8');
const harness = source.slice(0, source.indexOf('async function main(){'));
const scenario = String.raw`
(async () => {
  let app = harness();
  vm.runInContext("wifiConfirmedFor=null;registrationBluetoothLive=true;", app.context);
  await app.submit();
  assert.notEqual(app.get('registrationCloudStatus').dataset.state, 'bluetooth', 'Missing Wi-Fi confirmation must not be labelled Bluetooth disconnection');
  assert.match(app.get('registrationCloudMessage').textContent, /Wi-Fi/);
  assert.equal(app.calls.length, 0);
  console.log('PASS missing Wi-Fi confirmation does not claim Bluetooth disconnected');

  app = harness();
  app.context.reportRegistrationFailure(Object.assign(new Error('Connected GATT request timed out'), {code:'BLE_CONNECTION_FAILED',bluetooth_connected:true}));
  assert.equal(app.get('registrationCloudStatus').dataset.state, 'bluetooth_request');
  assert.equal(app.get('reconnectRegistrationBtn').textContent, 'Retry Bluetooth check');
  let reconnectOptions;
  app.window.EcoTrackHardwareCloud.reconnect = async (id, options) => {
    reconnectOptions = options;
    return {device_id:id,wifi_status:'connected',wifi_ssid:'Fixture network',ip_address:'10.0.0.4'};
  };
  await app.context.reconnectRegistrationController();
  assert.notEqual(reconnectOptions?.reset, true, 'Retry must not deliberately disconnect a healthy Bluetooth link');
  assert.equal(app.get('registrationCloudStatus').dataset.state, 'pending');
  assert.equal(app.get('nodeFormName').value, 'Receiver lab');
  assert.equal(app.calls.length, 0);
  console.log('PASS connected request retry preserves the Bluetooth link and all form entries');

  app = harness();
  vm.runInContext("registrationBluetoothLive=false;setRegistrationCloudStatus('bluetooth');", app.context);
  app.window.EcoTrackHardwareCloud.reconnect = async id => ({device_id:id,wifi_status:'connecting'});
  await app.context.reconnectRegistrationController();
  assert.equal(vm.runInContext('registrationBluetoothLive',app.context), true, 'A valid Bluetooth reply establishes the link even without Wi-Fi');
  assert.notEqual(app.get('registrationCloudStatus').dataset.state, 'bluetooth');
  assert.match(app.get('registrationCloudMessage').textContent, /Wi-Fi/);
  app.context.reportRegistrationFailure(Object.assign(new Error('Disconnected'), {code:'BLE_DISCONNECTED'}));
  assert.equal(vm.runInContext('registrationBluetoothLive',app.context), false);
  assert.equal(app.get('registrationCloudStatus').dataset.state, 'bluetooth');
  console.log('PASS Wi-Fi failure and actual Bluetooth disconnection remain distinct');
})().catch(error => { console.error(error); process.exitCode = 1; });
`;
vm.runInNewContext(harness + scenario, {require,process,console,TextEncoder,structuredClone}, {filename:'registration-connection-states.js'});
