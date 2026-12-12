'use strict';
const assert = require('node:assert/strict');
const {test} = require('node:test');
const {createSensorHarness} = require('./helpers/sensor-workspace-harness');

test('AC State is the recorded operating mode independently of requested or physical power', () => {
  const {context} = createSensorHarness();
  const row = {observed_at: '2026-10-19T16:00:03Z', sensor_name: 'Fixture', ac_on: false,
    control_snapshot: {configured_state: {power: false, temp: 26, fan: 'low', mode: 'cool'}}};
  const values = context.logValues(row, true);
  assert.equal(values.length, 11);
  assert.match(values[0], /20\/10\/2026|20 Oct 2026/);
  assert.equal(values[6], 'COOL');
  assert.equal(values[7], 26);
  assert.equal(values[8], 'LOW');
  assert.equal(values[9], '—');
  assert.equal(values[10], '—');
  assert.equal(context.logValues(row)[6], 'Confirmed OFF');
  const noMode = context.logValues({...row, control_snapshot: {configured_state: {power: true, temp: 25}}}, true);
  assert.equal(noMode[6], '—');
  assert.equal(noMode[7], 25);
});


test('logs resolve registered controller metadata only for the exact recorded AC assignment', () => {
  const {context} = createSensorHarness();
  context.registryDevices = [{id:'controller-one',cloud_node_id:'controller-one',name:'AC DEVICE 1',aircon_id:'ac-one',aircon_type:'Split Type',location:'Building A · Floor 1 · Room 1'}];
  const row = {observed_at:'2026-11-12T00:00:00Z',cloud_node_id:'controller-one',device_id:'esp32-fixture',sensor_name:'esp32-fixture',aircon_id:'ac-one'};
  const values = context.logValues(row,true);
  assert.equal(values[1],'AC DEVICE 1');
  assert.deepEqual(Array.from(values.slice(2,6)),['Building A','Floor 1','Room 1','Split Type']);
  const previous = context.logValues({...row,aircon_id:'old-ac'},true);
  assert.deepEqual(Array.from(previous.slice(2,6)),['—','—','—','—']);
  const recorded = context.logValues({...row,sensor_name:'Previous name',location:'Old Building · Old Floor · Old Room',aircon_type:'Window Type'},true);
  assert.deepEqual(Array.from(recorded.slice(1,6)),['Previous name','Old Building','Old Floor','Old Room','Window Type']);
  const unrelated = context.logValues({...row,cloud_node_id:'unrelated-controller'},true);
  assert.equal(unrelated[1],'esp32-fixture');
  assert.deepEqual(Array.from(unrelated.slice(2,6)),['—','—','—','—']);
});
