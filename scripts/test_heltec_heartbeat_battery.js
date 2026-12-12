'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '../firmware/heltec_dual_ir_charge/device_1/device_1.ino'), 'utf8');

// Exercise the actual C++ battery branches with GPIO/time doubles. The Arduino
// build checks the types; these tests do not simulate physical ADC calibration.
function batteryBoard({ storedPercent = -1, raw = 2500, pinMv = 1900, legacyCache = false } = {}) {
  let now = 100, reads = 0;
  const persisted = new Map([[legacyCache ? 'batpct' : 'bat2pct', storedPercent]]);
  const pins = [], samples = [], attenuations = [];
  const block = source.match(/\/\/ BEGIN REAL BATTERY SOURCE\r?\n([\s\S]*?)\/\/ END REAL BATTERY SOURCE/)[1];
  let code = block
    .replace(/static_assert\([\s\S]*?\);/g, '')
    .replace(/constexpr (?:float|int) (\w+)\[\] = \{([^}]+)\};/g, 'const $1 = [$2];')
    .replace(/\b(?:void|float|int) (\w+)\(/g, 'function $1(')
    .replace(/\bconstexpr (?:uint\d+_t|int|float|bool) /g, 'const ')
    .replace(/\bstatic (?:uint\d+_t|int|float|bool) /g, 'let ')
    .replace(/\bconst (?:uint\d+_t|int|float|bool) /g, 'const ')
    .replace(/\b(?:uint\d+_t|size_t|int|float|bool) (\w+) =/g, 'let $1 =')
    .replace(/\b(?:uint\d+_t|size_t|int|float|bool|JsonObject) (?=\w)/g, '')
    .replace(/\b(\d+)UL\b/g, '$1')
    .replace(/\b(\d+(?:\.\d+)?)f\b/g, '$1')
    .replace(/\((?:gpio_num_t|unsigned long)\)/g, '')
    .replace(/\bnullptr\b/g, 'null');
  code += '\nthis.api = { restoreBatteryLatch, beginBatteryStatus, prepareBatterySnapshot, writeBatteryStatus, updateReportedBatteryPercent, suspendBatteryStatus };';
  const env = vm.createContext({
    peripheralsAwake: true, NAN: NaN, HIGH: 1, LOW: 0, OUTPUT: 1,
    INPUT: 0, INPUT_PULLUP: 2, INPUT_PULLDOWN: 3, ADC_11db: 3,
    isfinite: Number.isFinite, fabsf: Math.abs, abs: Math.abs, lroundf: Math.round,
    min: Math.min, max: Math.max, int: Math.trunc, float: Number,
    uint32_t: value => value >>> 0, millis: () => now, delay: ms => { now += ms; },
    pinMode() {}, digitalWrite: (pin, level) => pins.push([pin, level]), digitalRead: () => 1,
    analogRead: pin => { reads++; samples.push(pin); return raw; }, analogReadMilliVolts: () => pinMv,
    analogReadResolution() {}, analogSetAttenuation: value => attenuations.push(value),
    gpio_deep_sleep_hold_dis() {}, gpio_deep_sleep_hold_en() {},
    gpio_hold_dis() {}, gpio_hold_en() {}, Serial: { printf() {} },
    prefs: {
      getInt: (key, fallback) => persisted.has(key) ? persisted.get(key) : fallback,
      getFloat: (key, fallback) => persisted.has(key) ? persisted.get(key) : fallback,
      putInt: (key, value) => persisted.set(key, value),
      putFloat: (key, value) => persisted.set(key, value),
    },
  });
  vm.runInContext(code, env);
  env.api.restoreBatteryLatch();
  env.api.beginBatteryStatus();
  return {
    api: env.api, env, pins, samples, attenuations, get now() { return now; }, get reads() { return reads; },
    advance(ms) { now += ms; }, setRaw(value) { raw = value; },
    report() { const config = {}; env.api.writeBatteryStatus(config); return config; },
  };
}

test('a bounded ADC window produces real voltage without inventing an initial percent', () => {
  const board = batteryBoard();
  const started = board.now;
  board.api.prepareBatterySnapshot();
  assert.equal(board.reads, 16);
  assert.ok(board.now - started >= 325 && board.now - started <= 350);
  const report = board.report();
  assert.ok(Math.abs(report.battery_voltage - 3.8) < 0.0001);
  assert.equal(report.battery_percent_estimate, null);
});

test('external GPIO2 divider measures the 1S battery range without the old ADC saturation', () => {
  for (const [pinMv, packVolts] of [[1500, 3.0], [1800, 3.6], [2100, 4.2]]) {
    const board = batteryBoard({ pinMv });
    board.api.prepareBatterySnapshot();
    assert.ok(Math.abs(board.report().battery_voltage - packVolts) < 0.0001);
    assert.ok(board.samples.length === 16 && board.samples.every(pin => pin === 2));
    assert.deepEqual(board.attenuations, [3], 'Use 11 dB for the external divider');
    assert.ok(board.pins.filter(([pin]) => pin === 37).every(([, level]) => level === 1),
      'Never enable the unrelated on-board divider while sampling GPIO2');
  }
});

test('old on-board battery cache cannot label the new external reading with a stale percentage', () => {
  const board = batteryBoard({ storedPercent: 100, legacyCache: true });
  board.api.prepareBatterySnapshot();
  assert.equal(board.report().battery_percent_estimate, null);
  assert.ok(Math.abs(board.report().battery_voltage - 3.8) < 0.0001);
});

test('disconnected, saturated and miswired battery ADC inputs remain unknown', () => {
  for (const sample of [{ raw: 0 }, { raw: 4095 }, { pinMv: 0 }, { pinMv: 3300 }, { pinMv: 2200 }, { pinMv: 775 }]) {
    const board = batteryBoard({ ...sample, storedPercent: 60 });
    board.api.prepareBatterySnapshot();
    assert.equal(board.report().battery_voltage, null);
    assert.equal(board.report().battery_percent_estimate, null);
  }
});

test('a main-loop stall cannot permanently prevent the next battery snapshot', () => {
  const board = batteryBoard({ storedPercent: 60 });
  board.advance(10000);
  board.api.prepareBatterySnapshot();
  assert.equal(board.reads, 16);
  assert.ok(Number.isFinite(board.report().battery_voltage));
  assert.equal(board.report().battery_percent_estimate, 60);
});

test('initial percentage accepts a stable two-point noise window after eight snapshots', () => {
  const clean = batteryBoard();
  clean.api.prepareBatterySnapshot();
  clean.api.suspendBatteryStatus();
  clean.api.beginBatteryStatus();
  for (const value of [50, 51, 49, 50, 51, 49, 50, 51]) clean.api.updateReportedBatteryPercent(value);
  clean.api.prepareBatterySnapshot();
  assert.equal(clean.report().battery_percent_estimate, 50);
});

test('transient percentage changes do not move a confirmed level', () => {
  const board = batteryBoard({ storedPercent: 60 });
  board.api.prepareBatterySnapshot();
  for (const value of [61, 59, 62, 58, 60, 61, 59]) board.api.updateReportedBatteryPercent(value);
  assert.equal(board.report().battery_percent_estimate, 60);
});

test('rejected ADC readings remain unavailable even when an old percentage is saved', () => {
  const board = batteryBoard({ storedPercent: 60 });
  board.api.prepareBatterySnapshot();
  board.advance(2100);
  board.setRaw(0);
  board.api.prepareBatterySnapshot();
  assert.equal(board.report().battery_voltage, null);
  assert.equal(board.report().battery_percent_estimate, null);
});

test('sleep suspends physical sampling and clears live battery reporting', () => {
  const board = batteryBoard({ storedPercent: 60 });
  board.api.prepareBatterySnapshot();
  const count = board.reads;
  board.api.suspendBatteryStatus();
  board.env.peripheralsAwake = false;
  board.api.prepareBatterySnapshot();
  assert.equal(board.reads, count);
  assert.equal(board.report().battery_voltage, null);
});

function scheduler() {
  let now = 1000, scans = 0, uploads = 0, captures = 0, begun = 0, deliver = true;
  const text = value => ({ length: () => value.length, isEmpty: () => !value });
  const env = vm.createContext({
    millis: () => now, uint32_t: value => value >>> 0, min: Math.min,
    CLOUD_POLL_MS: 2000, intervalMs: 5000, lastCloudPoll: now,
    learningId: text(''), pendingAck: text(''), captureDirty: false,
    ssid: text('saved'), projectUrl: text('https://example.invalid'),
    deviceToken: text('token'), cloudStatus: 'verified', clockReady: () => true,
    validToken: () => true, WiFi: { status: () => 3 }, WL_CONNECTED: 3,
    cloudHeartbeatConfirmed: true, telemetryStorageStarted: false,
    telemetryLastPollMs: 0, lastTelemetryAttemptMs: 0, telemetryRetryMs: 0,
    telemetryOutbox: {
      ready: false, remaining: 558,
      begin() { begun++; now += 2; },
      recoverStep() { scans++; now += 20; if (--this.remaining === 0) this.ready = true; },
      pending: () => 558,
    },
    captureTelemetryReading() { captures++; },
    prepareTelemetryBatch: () => true, clearTelemetryBatch() {},
    deliverTelemetryReadings() { uploads++; now += 100; return deliver; },
  });
  const code = source.match(/\nvoid serviceTelemetryBacklog\(\) \{[\s\S]*?(?=\nvoid setup\(\))/)[0]
    .replace('void serviceTelemetryBacklog()', 'function serviceTelemetryBacklog()')
    .replace(/\bconst (?:uint32_t|bool) /g, 'const ')
    .replace(/\b(\d+)UL\b/g, '$1');
  vm.runInContext(code, env);
  return { env, get now() { return now; }, get scans() { return scans; },
    get uploads() { return uploads; }, get begun() { return begun; },
    get captures() { return captures; }, advance(ms) { now += ms; },
    failUploads() { deliver = false; }, run() { env.serviceTelemetryBacklog(); } };
}

test('flash recovery yields while hundreds of retained readings are indexed', () => {
  const state = scheduler(), heartbeats = [state.now];
  state.run();
  while (!state.env.telemetryOutbox.ready) {
    if (state.now - state.env.lastCloudPoll >= 2000) {
      state.env.lastCloudPoll = state.now;
      heartbeats.push(state.now);
    }
    state.run();
    state.advance(5);
  }
  assert.equal(state.begun, 1);
  assert.equal(state.scans, 558);
  assert.equal(state.uploads, 0);
  assert.ok(heartbeats.length >= 5);
  assert.ok(heartbeats.slice(1).every((stamp, index) => stamp - heartbeats[index] <= 2025));
});

test('a due heartbeat defers flash work and uploads', () => {
  const state = scheduler();
  state.advance(1800);
  state.run();
  assert.equal(state.begun, 0);
  assert.equal(state.captures, 0);
  assert.equal(state.uploads, 0);
});

test('offline startup eventually enables storage without waiting forever for a heartbeat', () => {
  const state = scheduler();
  state.env.cloudHeartbeatConfirmed = false;
  state.env.WiFi.status = () => 0;
  state.run();
  assert.equal(state.begun, 0);
  state.advance(15000);
  state.run();
  assert.equal(state.begun, 1);
});

test('failed backlog delivery backs off instead of retrying every heartbeat', () => {
  const state = scheduler();
  state.env.telemetryStorageStarted = true;
  state.env.telemetryOutbox.ready = true;
  state.failUploads();
  state.run();
  assert.equal(state.uploads, 1);
  assert.equal(state.env.telemetryRetryMs, 5000);
  state.advance(2000);
  state.env.lastCloudPoll = state.now;
  state.run();
  assert.equal(state.uploads, 1);
  state.advance(3100);
  state.env.lastCloudPoll = state.now;
  state.run();
  assert.equal(state.uploads, 2);
  assert.equal(state.env.telemetryRetryMs, 10000);
});


function batchPreparation({failAt=-1}={}) {
 let reads=0;
 const request={clear(){delete this.p_device_id;delete this.p_token;delete this.p_readings;}};
 const makeArray=()=>{const values=[];values.size=()=>values.length;return values;};
 const retained=[1,2,3,4,5].map(sequence=>({sequence,report_id:'fixture-'+sequence}));
 const env=vm.createContext({
  telemetryDeliveryRequest:request,telemetryBatchRegistry:'',registryId:'registered',deviceId:'fixture-device',deviceToken:'fixture-token',
  TELEMETRY_UPLOAD_BATCH:4,lastTelemetryAttemptMs:0,telemetryRetryMs:0,millis:()=>1234,
  min:Math.min,strcmp:(a,b)=>a===b?0:1,makeArray,
  telemetryOutbox:{pending:()=>retained.length,batch(values,limit){
   const before=values.length;
   if(before!==failAt && before<limit){values.push(retained[before]);reads++;}
   return values.length;
  }},
 });
 const code=source.match(/\nvoid clearTelemetryBatch\(\) \{[\s\S]*?(?=bool deliverTelemetryReadings\()/)[0]
  .replace('void clearTelemetryBatch()','function clearTelemetryBatch()')
  .replace('bool prepareTelemetryBatch()','function prepareTelemetryBatch()')
  .replace('telemetryDeliveryRequest["p_token"] | ""','(telemetryDeliveryRequest["p_token"] || "")')
  .replace('deviceToken.c_str()','deviceToken')
  .replace('telemetryDeliveryRequest["p_readings"].to<JsonArray>();','telemetryDeliveryRequest.p_readings=makeArray();')
  .replace('telemetryDeliveryRequest["p_readings"].as<JsonArray>()','telemetryDeliveryRequest.p_readings')
  .replace(/JsonArray readings =/g,'const readings =')
  .replace(/const size_t /g,'const ')
  .replace(/\b(\d+)UL\b/g,'$1');
 vm.runInContext(code,env);
 return{env,request,retained,get reads(){return reads;},step:()=>env.prepareTelemetryBatch()};
}
test('prepared delivery reads one retained file per loop and keeps a FIFO prefix',()=>{
 const state=batchPreparation();
 assert.equal(state.step(),false);assert.equal(state.reads,1);
 assert.equal(state.step(),false);assert.equal(state.reads,2);
 assert.equal(state.step(),false);assert.equal(state.reads,3);
 assert.equal(state.step(),true);assert.equal(state.reads,4);
 assert.deepEqual(Array.from(state.request.p_readings,row=>row.sequence),[1,2,3,4]);
 assert.equal(state.retained.length,5,'Prefetch never acknowledges or deletes records');
});
test('credential changes invalidate prepared authentication before another upload',()=>{
 const state=batchPreparation();state.step();state.step();
 state.env.deviceToken='replacement-token';state.env.registryId='replacement-node';
 assert.equal(state.step(),false);
 assert.equal(state.request.p_token,'replacement-token');
 assert.equal(state.request.p_readings.length,1);
 assert.equal(state.env.telemetryBatchRegistry,'replacement-node');
});
test('an unreadable retained head backs off and a valid prefix can still be delivered',()=>{
 const blocked=batchPreparation({failAt:0});
 assert.equal(blocked.step(),false);assert.equal(blocked.env.telemetryRetryMs,5000);
 assert.equal(blocked.retained.length,5);
 const partial=batchPreparation({failAt:2});
 partial.step();partial.step();assert.equal(partial.step(),true);
 assert.equal(partial.request.p_readings.length,2);
 assert.equal(partial.retained.length,5);
});
test('flash preparation that consumes the network slot yields to the next heartbeat',()=>{
 const state=scheduler();state.env.telemetryStorageStarted=true;state.env.telemetryOutbox.ready=true;
 state.env.prepareTelemetryBatch=()=>{state.advance(1800);return true;};
 state.run();assert.equal(state.uploads,0);
 state.env.lastCloudPoll=state.now;state.env.prepareTelemetryBatch=()=>true;
 state.run();assert.equal(state.uploads,1);
});

