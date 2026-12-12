'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = process.env.ECOTRACK_DESKTOP_ROOT || path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function workspace(saved, filename = 'control.html') {
  const events = {}, redirects = [], classes = new Set();
  const location = { href: 'http://localhost/' + filename, protocol: 'http:', host: 'localhost', replace: value => redirects.push(value) };
  const document = {
    documentElement: { dataset: {}, classList: { add: name => classes.add(name), toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); } } },
    head: { appendChild() {} }, body: {},
    createElement: () => ({}), getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    addEventListener: (name, callback) => { events[name] = callback; },
  };
  const localStorage = { getItem: key => key === 'ecoTrack_workspace_mode' ? saved : null, setItem() {}, removeItem() {} };
  const window = { addEventListener: (name, callback) => { events[name] = callback; } };
  vm.runInNewContext(read('public/js/app-mode.js'), { window, document, localStorage, location, URL, Object });
  events.DOMContentLoaded?.();
  return { api: window.EcoTrackMode, document, events, redirects };
}

test('saved workspace choices cannot hide monitoring or control pages', () => {
  for (const saved of [null, 'monitoring', 'controller', 'both']) {
    for (const page of ['control.html', 'telemetry.html', 'nodes.html', 'sensor-logs.html']) {
      const state = workspace(saved, page);
      assert.equal(state.api.mode, 'both');
      assert.equal(state.api.home(), 'dashboard.html');
      assert.equal(state.document.documentElement.dataset.ecoMode, 'both');
      assert.deepEqual(state.redirects, []);
      assert.equal(typeof state.api.setMode, 'undefined');
      state.events.storage?.({ key: 'ecoTrack_workspace_mode', newValue: 'monitoring' });
      assert.equal(state.api.mode, 'both');
    }
  }
});

test('sidebar keeps Control Dashboard and Aircon Control and omits retired links', () => {
  const sidebar = read('public/sidebar-template.html');
  assert.doesNotMatch(sidebar, /sidebarModeSwitch|data-workspace-toggle|Monitoring and Controlling Mode/);
  const start = sidebar.indexOf('>Control Center</div>');
  const end = sidebar.indexOf('class="sidebar-section-header"', start);
  assert.ok(start >= 0 && end > start);
  const control = sidebar.slice(start, end);
  for (const page of ['dashboard.html', 'control.html']) assert.ok(control.includes('href="' + page + '"'));
  assert.ok(sidebar.includes('href="sensor-logs.html"'));
  assert.doesNotMatch(sidebar, /href="(?:analytics|telemetry)\.html"|>AC Monitoring<\/div>/);
  assert.doesNotMatch(read('public/js/sidebar-loader.js'), /v25-sidebar-mode-switch/);
});

test('the retired Analytics document redirects old URLs to Forecast', () => {
  const html = read('public/analytics.html');
  const location = { href: 'file:///app/public/analytics.html?date=2026-11-11', search: '?date=2026-11-11' };
  let destination;
  location.replace = href => { destination = href; };
  vm.runInNewContext(html.match(/<script>([\s\S]+?)<\/script>/)[1], {location, URL});
  assert.equal(destination, 'file:///app/public/sensor-logs.html?date=2026-11-11');
  assert.match(html, /href="sensor-logs\.html"/);
  assert.doesNotMatch(html, /sensor-workspace|<h1>Analytics<\/h1>/);
});

test('registration has no device role field and always submits controller capabilities', () => {
  const html = read('public/nodes.html');
  assert.doesNotMatch(html, /nodeFormDeviceMode/);
  const elements = new Map();
  const element = id => { if (!elements.has(id)) elements.set(id, { value: '', hidden: true, setAttribute() {}, focus() {}, classList: { remove() {} } }); return elements.get(id); };
  const context = { window: {}, document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [] } };
  vm.runInNewContext(read('public/js/controller-registration.js'), context);
  const registration = context.window.EcoTrackControllerRegistration;
  element('nodeFormDeviceMode').value = 'monitoring';
  assert.equal(registration.fields().device_mode, 'controller');
  assert.equal(registration.fields().sensor_config, null);
  registration.reset();
  assert.equal(registration.fields().device_mode, 'controller');
  assert.equal(registration.setDeviceMode, undefined);
});

test('reconnecting legacy devices loads controller assignments and preserves edited drafts', async () => {
  const html = read('public/nodes.html');
  const start = html.indexOf('async function refreshRegistrationStatus(');
  const end = html.indexOf('function updateRegistrationRecoveryAction()', start);
  assert.ok(start > 0 && end > start);
  for (const touched of [false, true]) {
    let choicesLoaded = false;
    const elements = new Map();
    const element = id => { if (!elements.has(id)) elements.set(id, { value: id === 'nodeFormName' ? 'Edited name' : '' }); return elements.get(id); };
    const context = {
      registrationSessionVersion: 1, registrationCheckRevision: 0, selectedBleDevice: { nodeId: 'fixture-device' },
      modal: { classList: { contains: () => false } }, registrationCheck: null, registrationDraftTouched: touched,
      document: { getElementById: element }, _cachedRooms: [], _cachedFloors: [], _cachedBuildings: [],
      registrationUi: { setType() {}, chooseMode() {} },
      registrationAircons: [{ id: 'occupied-ac' }],
      loadRegistrationAirconChoices: async () => { choicesLoaded = true; },
      stopRegistrationStatusCheck() {}, scheduleRegistrationStatusCheck() {}, updateRegistrationSave() {}, updateConfigSummary() {}, setRegistrationCloudStatus() {}, refreshExistingWifiPanel() {},
      reportRegistrationFailure: error => { throw error; },
      window: { EcoTrackHardwareCloud: { registrationStatus: async () => ({ state: 'reuse', node: { name: 'Saved sensor', device_mode: 'monitoring' }, aircon: { id: 'occupied-ac' } }) }, EcoTrackControllerLocations: { bind() {} } },
    };
    vm.runInNewContext(html.slice(start, end) + ';this.refresh = refreshRegistrationStatus;', context);
    await context.refresh({ device_id: 'fixture-device' }, true);
    assert.equal(choicesLoaded, true);
    if (!touched) assert.equal(element('nodeFormAircon').value, 'occupied-ac');
    assert.equal(element('nodeFormName').value, touched ? 'Edited name' : 'Saved sensor');
  }
});
