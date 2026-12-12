(function (root) {
  'use strict';
  const displayedReadings = new Map();
  const stateLabels = { charging: 'Charging', full: 'Fully charged', discharging: 'On battery' };
  const displayKey = nodeId => 'ecoTrack_battery_display:' + nodeId;

  function acceptHeartbeat(next, previous, now = Date.now()) {
    const timestamp = value => typeof value?.last_seen === 'string' ? Date.parse(value.last_seen) : NaN;
    const incoming = timestamp(next), cached = timestamp(previous);
    return Number.isFinite(incoming) && incoming <= now + 5000 &&
      (!Number.isFinite(cached) || cached > now + 5000 || incoming >= cached);
  }
  function read(device, now = Date.now()) {
    const hardware = device?.cloud_state || device;
    const config = hardware?.applied_config;
    const candidates = config && Object.prototype.hasOwnProperty.call(config, 'battery_percent_estimate')
      ? [config.battery_percent_estimate]
      : [hardware?.battery_percent, hardware?.capabilities?.battery_percent, device?.battery_percent,
        ['percent', '%'].includes(device?.battery_unit) ? device.battery : null];
    const percent = candidates.find(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100) ?? null;
    const seen = Date.parse(hardware?.last_seen || '');
    const wake = Date.parse(hardware?.sleeping_until || '');
    const live = acceptHeartbeat(hardware, null, now) && now - seen <= 45000 &&
      !(Number.isFinite(wake) && wake > now) && !['offline', 'sleeping'].includes(hardware?.connection_status);
    let state = null;
    if (live && percent !== null) {
      if (config?.battery_charging === true && config.battery_charge_state === 'charging' && percent < 100) state = 'charging';
      if (config?.battery_charging === false && (config.battery_charge_state === 'discharging' || config.battery_charge_state === 'full' && percent === 100)) state = config.battery_charge_state;
    }
    return { percent, reported: percent !== null, live, state, charging: state === 'charging',
      label: stateLabels[state] || '' };
  }
  function markup(reading) {
    const text = reading.reported ? Math.round(reading.percent) + '%' : 'Not reported';
    const label = text + (reading.label ? ' · ' + reading.label : '');
    const fill = reading.reported ? `<rect x="3" y="8" width="${16 * reading.percent / 100}" height="8" rx=".5" fill="currentColor" stroke="none"/>` : '';
    const icon = reading.charging
      ? `<svg viewBox="0 0 24 18" width="22" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" style="color:var(--eco-success,currentColor);flex:none" aria-hidden="true">
          <rect x="1.2" y="2.5" width="19.3" height="13" rx="2.5"/><path d="M23 7.5v3"/>
          <path data-battery-bolt d="M3.6 4.8h14.6v8.4H3.6z M12.4 5.4 8.4 9.8h2.8l-.6 2.8 4.1-4.5h-2.9z" fill="currentColor" fill-rule="evenodd" stroke="none"/>
        </svg>`
      : `<svg viewBox="0 0 24 24" width="22" height="18" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="1" y="6" width="20" height="12" rx="2"/><path d="M23 10v4"/>${fill}</svg>`;
    return `<span class="ecotrack-battery" style="display:inline-flex;align-items:center;gap:.4em;flex-wrap:wrap" aria-label="${label}">${icon}<span>${label}</span></span>`;
  }
  function restoreDisplay(nodeId, now) {
    try {
      const cached = JSON.parse(root.sessionStorage?.getItem(displayKey(nodeId)) || 'null');
      if (!cached || !Number.isFinite(cached.seen) || cached.seen > now + 5000 || now - cached.seen > 45000 ||
          !Number.isInteger(cached.percent) || cached.percent < 0 || cached.percent > 100) return null;
      const { seen, percent, candidate, matches, crossings } = cached;
      const state = Object.hasOwn(stateLabels, cached.state) ? cached.state : null;
      const entry = { seen, candidate, matches, crossings, reading: { percent, state, reported: true, live: true,
        charging: state === 'charging', label: stateLabels[state] || '' } };
      displayedReadings.set(nodeId, entry);
      return entry;
    } catch (_) { return null; }
  }

  function rememberDisplay(nodeId, entry) {
    displayedReadings.set(nodeId, entry);
    const { seen, candidate, matches, crossings, reading: { percent, state } } = entry;
    try {
      root.sessionStorage?.setItem(displayKey(nodeId), JSON.stringify({ seen, percent, state, candidate, matches, crossings }));
    } catch (_) { /* Keep in-memory smoothing if storage is unavailable. */ }
  }

  function stabilizeReading(device, reading, now = Date.now()) {
    const hardware = device?.cloud_state || device;
    const nodeId = hardware?.device_id || device?.db_id || hardware?.node_id || device?.node_id;
    if (!nodeId || !reading.live) return reading;

    const previous = displayedReadings.get(nodeId) || restoreDisplay(nodeId, now);
    if (!reading.reported) {
      return previous && now - previous.seen <= 45000
        ? { ...previous.reading, live: false, state: null, charging: false, label: 'Last reading' }
        : reading;
    }

    const seen = Date.parse(hardware.last_seen);
    const percent = Math.round(reading.percent);
    if (previous && seen < previous.seen) return previous.reading;

    const current = { ...reading, percent };
    if (!previous || seen - previous.seen > 45000 ||
        previous.reading.state !== reading.state || percent === 0 || percent === 100 ||
        Math.abs(percent - previous.reading.percent) > 4) {
      rememberDisplay(nodeId, { seen, reading: current, candidate: percent, matches: 0, crossings: 0 });
      return current;
    }

    // A refresh can render the same heartbeat multiple times. Only a new sample confirms a small change.
    if (seen > previous.seen) {
      previous.seen = seen;
      previous.matches = previous.candidate === percent ? previous.matches + 1 : 1;
      previous.candidate = percent;
      const crossesLowThreshold = (percent <= 20) !== (previous.reading.percent <= 20);
      previous.crossings = crossesLowThreshold ? previous.crossings + 1 : 0;
      if (previous.matches >= 3 || previous.crossings >= 3) {
        previous.reading = current;
        previous.crossings = 0;
      }
      rememberDisplay(nodeId, previous);
    }
    return previous.reading;
  }

  function render(element, device, now, { stabilize = false } = {}) {
    if (!element) return;
    const raw = read(device, now);
    const reading = stabilize ? stabilizeReading(device, raw, now) : raw;
    element.innerHTML = markup(reading);
    element.dataset.reported = String(reading.reported);
    element.title = reading.reported ? (reading.live ? 'Battery reported by this device' : 'Last reported battery percentage') : 'No battery percentage reported by this device';
    return reading;
  }
  root.EcoTrackBattery = { acceptHeartbeat, read, markup, render };
})(typeof window !== 'undefined' ? window : globalThis);
