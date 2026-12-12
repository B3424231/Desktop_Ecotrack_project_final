/* Sensor project page structure, using the controller shell and real local sensor records. */
(function () {
  'use strict';
  const page = document.body.dataset.sensorPage;
  const $ = id => document.getElementById(id);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const deviceLabel = value => window.ecoDeviceDisplayName?.(value) || String(value ?? 'AC controller');
  const num = (value, digits = 1) => Number.isFinite(value) ? value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }) : '—';
  const stamp = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('en-SG', { timeZone: 'Asia/Singapore', hour12: true }) : 'No reading';
  const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  let observationDate = today();
  const badge = (label, tone = '') => `<span class="sensor-badge ${tone}">${esc(label)}</span>`;
  const state = (sample, fresh = true) => sample?.ac_on == null ? '<span title="Waiting for confirmed AC ON/OFF feedback">'+badge('Not reported')+'</span>' : !fresh ? badge('No recent feedback') : badge(sample.ac_on ? 'Confirmed ON' : 'Confirmed OFF', 'good');
  const observedModes = {cool:'Cold', fan:'Fan Only', fan_only:'Fan Only', dry:'Dry', auto:'Auto', heat:'Heat', off:'Off'};
  const modeLabel = (sample, fresh = true) => fresh ? (sample?.ac_on === false ? 'Off' : observedModes[sample?.operating_mode] || 'Not reported') : 'Not reported';
  let nodes = [], registryDevices = [], stats = null, energy = null, previousEnergy = null, history = [], loaded = false, available = false;
  let intervalPage = 1, intervalSelection = '';
  let energySelection = '', snapshotKey = '', energyFresh = false;
  let initialLoadSettled = false, errorClearTimer = null, errorShownAt = 0, errorSignature = '';
  const ERROR_MIN_VISIBLE_MS = 5000;
  let dataVersion = null, dataGeneration = null, locationsChecked = 0;
  let heartbeatChannel = null, heartbeatChecked = 0, heartbeatScope = '';
  let heartbeatAccount = window.EcoDataBus?._sessionScope() || '';
  let heartbeatController, heartbeatIDs = new Set();
  const heartbeats = new Map(), registryMetadata = new Map();
  const liveMeasurements = new Map(), liveNodeValues = new Map(), liveAircons = new Map();
  let heartbeatInFlight = false;
  let liveDetailId = null;
  const registryFields = {nodes:['id','name','room_id','device_mode','monitoring_id','monitor_aircon_id','interval_val','interval_unit','wake_time','sleep_time','sensor_config'],aircons:['id','name','asset_tag','aircon_type','controller_node_id','node_id'],rooms:['id','name','floor_id'],floors:['id','name','building_id'],buildings:['id','name']};
  const registryFingerprint = (table,row) => JSON.stringify(registryFields[table].map(field => row?.[field] ?? null));
  const sessionKey = () => (page === 'logs' ? 'sensor-ac-settings-v3:' : 'sensor-energy-v5:') + page + ':' + (page === 'telemetry' ? '' : query().toString()) + ':' + pageNumber;
  function ageCachedNodes() {
    nodes = nodes.map(node => {
      const age = (Date.now() - Date.parse(node.latest?.observed_at || '')) / 1000;
      const fresh = node.fresh && age >= -5 && age <= Math.max(15, 3 * node.expected_interval_seconds);
      return { ...node, fresh: Boolean(fresh), status: node.latest && !fresh ? 'Stale' : node.status };
    });
  }
  function restoreSnapshot() {
    const saved = window.EcoDataBus?.getCached(sessionKey());
    if (!saved || !Array.isArray(saved.nodes)) return;
    ({nodes, stats, energy, previousEnergy = null, history, total, registryDevices, locationRegistry} = saved);
    dataVersion = saved.dataVersion ?? null; dataGeneration = saved.dataGeneration ?? null;
    lastRefreshAt = saved.lastRefreshAt || null;
    snapshotKey = sessionKey(); loaded = true; available = true;
    if (page === 'logs') energySelection = query().toString();
    ageCachedNodes();
    $('sensorConnection').textContent = 'Cached data · refreshing';
  }
  let consumersView = null;
  let controller, exportController, revision = 0, running = false, exporting = false, pageNumber = 1, total = 0, period = 'daily', locationFilter = null;
  const charts = new Map();
  let fleetPosition={location:null,top:0}, lastRefreshAt=null;
  const rememberedView = window.EcoTrackPageState?.read() || {};
  const urlView = new URLSearchParams(window.location.search);
  const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value + 'T00:00:00Z')) && new Date(value + 'T00:00:00Z').toISOString().slice(0,10) === value;
  const viewValue = (field, parameter = field) => urlView.has(parameter) ? urlView.get(parameter) : rememberedView[field];
  const restoredPeriod = viewValue('period');
  if (['daily','weekly','monthly'].includes(restoredPeriod)) period = restoredPeriod;
  const restoredDate = viewValue('observationDate','date');
  if (validDate(restoredDate)) observationDate = restoredDate;
  const restoredPage = Number(viewValue('pageNumber','page'));
  if (Number.isInteger(restoredPage) && restoredPage > 0 && restoredPage <= 100000) pageNumber = restoredPage;
  if (typeof rememberedView.locationFilter === 'string') locationFilter = rememberedView.locationFilter;
  if (rememberedView.fleetPosition && typeof rememberedView.fleetPosition.location === 'string' && Number.isFinite(rememberedView.fleetPosition.top) && rememberedView.fleetPosition.top >= 0) fleetPosition = rememberedView.fleetPosition;
  let pendingSensorId = viewValue('sensorSelect','node_id');
  if (typeof pendingSensorId !== 'string' || pendingSensorId.length > 200) pendingSensorId = '';
  function saveView() {
    window.EcoTrackPageState?.save({model:$('sensorModel')?.value || 'extra_trees',sensorSelect:pendingSensorId || $('sensorSelect')?.value || '',sensorFrom:$('sensorFrom')?.value || '',sensorThrough:$('sensorThrough')?.value || '',sensorTimeStart:$('sensorTimeStart')?.value || '',sensorTimeEnd:$('sensorTimeEnd')?.value || '',observationDate,period,pageNumber,locationFilter,fleetPosition});
  }
  let cloudRegistryTask, registrySyncAt = 0, registrySyncResult = null;
  function syncCloudRegistry({force = false} = {}) {
    if (!window.electron?.invoke) return Promise.resolve(null);
    if (cloudRegistryTask) return cloudRegistryTask;
    if (!force && Date.now() - registrySyncAt < 60000) return Promise.resolve(registrySyncResult);
    let timer;
    cloudRegistryTask=Promise.race([
      Promise.resolve().then(()=>window.electron.invoke('monitoring-sync-registry')),
      new Promise(resolve=>{timer=setTimeout(()=>resolve({success:false,error:'Registered AC controllers took too long to sync. Retry the refresh.',code:'REGISTRY_SYNC_UNAVAILABLE',registry_preserved:true}),20000);})
    ]).then(result=>{
      registrySyncResult=result&&typeof result.success==='boolean'?result:{success:false,error:'The device registry sync was not confirmed. Retry the refresh.',code:'REGISTRY_SYNC_UNAVAILABLE',registry_preserved:true};
      return registrySyncResult;
    }).catch(failure=>{
      registrySyncResult={success:false,error:failure?.message || 'Registered AC controllers could not be synced. Retry the refresh.',code:'REGISTRY_SYNC_UNAVAILABLE',registry_preserved:true};
      return registrySyncResult;
    }).finally(()=>{clearTimeout(timer);registrySyncAt=Date.now();cloudRegistryTask=null;});
    return cloudRegistryTask;
  }
  let locationRegistry = { buildings: [], floors: [], rooms: [] }, registryTask;
  for (const [field, key] of [['buildings', 'ecoTrack_buildings'], ['floors', 'ecoTrack_floors'], ['rooms', 'ecoTrack_rooms']]) {
    try { const stored = JSON.parse((window.EcoTrackAccountStorage || localStorage).getItem(key) || '[]'); if (Array.isArray(stored)) locationRegistry[field] = stored; } catch (_) {}
  }

  function base() {
    const url = new URL(window.ECOTRACK_CONFIG?.backendUrl || window.electron?.env?.BACKEND_URL || 'http://localhost:5000');
    if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('AC controller readings require the local EcoTrack backend.');
    return url.origin + '/api/monitoring';
  }
  async function request(path, { signal, blob = false } = {}) {
    const abort = new AbortController(), cancel = () => abort.abort();
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, 8000);
    try {
      const result = await fetch(base() + path, { signal: abort.signal, cache: 'no-store' });
      if (!result.ok) throw new Error((await result.json().catch(() => ({}))).error || 'Local AC controller request failed.');
      return blob ? await result.blob() : await result.json();
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', cancel); }
  }
  function selected() { return nodes.filter(node => node.active && (!$('sensorSelect')?.value || node.id === $('sensorSelect').value) && (locationFilter === null || node.location === locationFilter)); }
  function filterDevices() {
    const active = nodes.filter(node => node.active);
    if (page !== 'logs') return active;
    const mapped = new Set(active.flatMap(node => [node.id, node.cloud_node_id]).filter(Boolean));
    return [...active, ...registryDevices.filter(node => node.cloud_node_id && !mapped.has(node.cloud_node_id) && !mapped.has(node.monitoring_id))
      .map(node => ({...node, id: node.cloud_node_id}))];
  }
  async function predictControllerEnergy(settings, {signal,model=$('sensorModel')?.value || 'extra_trees'} = {}) {
    const response = await fetch(new URL('/api/predict-recorded-energy', base()).href, {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({model,settings}), signal
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'The AC energy estimate is unavailable.');
    return result;
  }
  function controllerFutureCostContext() {
    const selectedDevice = $('sensorSelect')?.value;
    const devices = new Map();
    for (const node of filterDevices()) {
      if (!node.aircon_id || selectedDevice && node.id !== selectedDevice ||
          locationFilter !== null && node.location !== locationFilter) continue;
      const state = window.EcoTrackAirconState?.selectSettings(controlSnapshot(node)).state || {};
      const settings = {};
      for (const field of ['temp','fan','mode','eco','turbo','quiet','display']) {
        if (state[field] != null) settings[field] = state[field];
      }
      for (const [field, value] of [['swing',state.swing_vertical ?? state.swing],
        ['horizontal_swing',state.swing_horizontal ?? state.horizontal_swing]]) {
        if (value != null) settings[field] = value;
      }
      devices.set(node.aircon_id, {id:node.aircon_id,name:node.aircon_name || node.name,settings});
    }
    return {devices:[...devices.values()],tariff:tariff(),scope:'Selected AC units',modelId:$('sensorModel')?.value || 'extra_trees',
      reference:'Saved AC control settings',predict:predictControllerEnergy};
  }
  function telemetryDevices() {
    const measured=nodes.filter(node=>node.active), allowed=registryDevices.filter(node=>window.EcoTrackMode?.mode==='both' || ['monitoring','both'].includes(node.device_mode));
    const cards=measured.map(sensor=>{
      const registered=allowed.find(device=>device.monitoring_id===sensor.id);
      const cloudFirst=window.EcoTrackMode?.mode==='both' && registered?.device_mode==='both';
      const first=cloudFirst?registered.sensor_schedule:sensor.sensor_schedule,second=cloudFirst?sensor.sensor_schedule:registered?.sensor_schedule;
      return {...sensor,sensor_config:registered?.sensor_config ?? sensor.sensor_config,aircon_id:registered?.aircon_id || sensor.aircon_id,device_mode:registered?.device_mode || sensor.device_mode || 'monitoring',sensor_schedule:first || second ? Object.fromEntries(['wake_time','sleep_time','interval_seconds'].map(key=>[key,first?.[key]??second?.[key]??null])) : null};
    });
    return [...cards,...allowed.filter(node=>!measured.some(sensor=>sensor.id===node.monitoring_id))].map(presentLiveNode);
  }
  function readRegistryDevices(data) {
    for (const ac of data.aircons || []) rememberAirconObservation(ac);
    for (const table of Object.keys(registryFields)) for (const row of data[table] || []) if (row.id) registryMetadata.set(table + ':' + row.id, registryFingerprint(table,row));
    registryDevices=(data.nodes || []).map(node=>{
      const id=node.id || node.db_id || node.node_id;
      const room=locationRegistry.rooms.find(room=>room.id===node.room_id),floor=locationRegistry.floors.find(floor=>floor.id===room?.floor_id),building=locationRegistry.buildings.find(building=>building.id===floor?.building_id);
      const ac=(data.aircons || []).find(ac=>ac.id===node.monitor_aircon_id || ac.aircon_id===node.monitor_aircon_id || [id,node.node_id].filter(Boolean).some(value=>[ac.controller_node_id,ac.node_id].includes(value)));
      const parts=[building?.name,floor?.name,room?.name];
      const time=value=>typeof value==='string' && /^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value)?value.slice(0,5):null;
      const seconds=node.interval_val==null?NaN:Number(node.interval_val)*({seconds:1,minutes:60,hours:3600}[String(node.interval_unit || '').toLowerCase()] || NaN);
      const savedSchedule={wake_time:time(node.wake_time),sleep_time:time(node.sleep_time),interval_seconds:Number.isFinite(seconds) && seconds>=1 && seconds<=86400?seconds:null};
      return {id:'registry:'+id,cloud_node_id:id,sensor_config:node.sensor_config,registry_only:true,monitoring_id:node.monitoring_id,device_mode:node.device_mode || 'controller',active:true,fresh:false,latest:null,
        sensor_schedule:Object.values(savedSchedule).some(value=>value!==null)?savedSchedule:null,
        name:node.name || 'Device name unavailable',aircon_id:ac?.id,aircon_name:ac?.name || ac?.asset_tag || 'No aircon assigned',aircon_type:ac?.aircon_type || node.aircon_type,
        location:parts.every(Boolean)?parts.join(' · '):'',status:'Awaiting readings',
        readings:['temperature','rotation_rpm']};
    });
  }
  function query() {
    const params = new URLSearchParams();
    const sensorId = pendingSensorId || $('sensorSelect')?.value;
    if (sensorId) params.set('node_id', sensorId);
    let from = page === 'logs' ? observationDate : $('sensorFrom')?.value, through = $('sensorThrough')?.value || from;
    if (!from || !through || from > through) throw new Error('Choose a valid observation date range.');
    if (page === 'logs') {
      const day = new Date(from + 'T00:00:00Z');
      if (period === 'weekly') { day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7); from = day.toISOString().slice(0, 10); through = new Date(day.getTime() + 6 * 86400000).toISOString().slice(0, 10); }
      if (period === 'monthly') { from = from.slice(0, 7) + '-01'; const start = new Date(from + 'T00:00:00Z'); start.setUTCMonth(start.getUTCMonth() + 1); through = new Date(start.getTime() - 86400000).toISOString().slice(0, 10); }
    }
    params.set('from', new Date(from + 'T00:00:00+08:00').toISOString());
    params.set('to', new Date(Date.parse(through + 'T00:00:00+08:00') + 86400000).toISOString());
    if (page === 'logs') for (const [key, id] of [['start_time', 'sensorTimeStart'], ['end_time', 'sensorTimeEnd']]) if ($(id)?.value) params.set(key, $(id).value);
    if (page === 'logs') params.set('model', $('sensorModel')?.value || 'extra_trees');
    return params;
  }
  function error(message = '', retry = false) {
    const panel = $('sensorError');
    clearTimeout(errorClearTimer); errorClearTimer = null;
    if (!message) {
      const clear = () => { panel.hidden = true; panel.textContent = ''; errorSignature = ''; errorClearTimer = null; };
      const remaining = ERROR_MIN_VISIBLE_MS - (performance.now() - errorShownAt);
      if (!panel.hidden && remaining > 0) errorClearTimer = setTimeout(clear, Math.ceil(remaining));
      else clear();
      return;
    }
    // Hold the most recent failure long enough to read without delaying recovered data.
    errorShownAt = performance.now();
    const signature = JSON.stringify([message, page === 'telemetry' && retry, loaded]);
    if (!panel.hidden && errorSignature === signature) return;
    errorSignature = signature; panel.hidden = false;
    if (page !== 'telemetry' || !retry) { panel.textContent = message; return; }
    const refocus = panel.contains(document.activeElement);
    panel.innerHTML = `<div><strong>${esc(message)}</strong><p>Check that the EcoTrack local service is running, then retry. ${loaded ? 'Previously loaded records are kept below; check their measurement times.' : 'No current readings could be loaded.'}</p></div><button type="button" class="sensor-button" data-sensor-retry>Retry</button>`;
    panel.querySelector('[data-sensor-retry]').addEventListener('click', () => refresh());
    if (refocus) panel.querySelector('button').focus();
  }
  // Live observations affect the open view only; local history remains authoritative for logs.
  function rememberCloudReading(table, event) {
    const row = event.new, id = table === 'nodes' ? row?.id : row?.node_id;
    if (event.eventType === 'DELETE' || !id || !heartbeatIDs.has(id)) return;
    if (!['temp', 'temperature', 'rotation_rpm'].some(key => Object.prototype.hasOwnProperty.call(row, key))) return;
    if (table === 'nodes') {
      const previous = liveNodeValues.get(id), time = Date.parse(row.updated || '');
      if (!Number.isFinite(time) || time > Date.now() + 5000 || time < Date.parse(previous?.updated || '')) return;
      liveNodeValues.set(id, { ...previous, ...row });
      if (page === 'telemetry' && loaded && !document.hidden) renderFleet();
      return;
    }
    const at = row.observed_at, time = Date.parse(at || '');
    const previous = liveMeasurements.get(id);
    if (!Number.isFinite(time) || time > Date.now() + 5000 || time < Date.parse(previous?.observed_at || '')) return;
    const temperature = table === 'nodes' ? row.temp : row.temperature;
    const sample = { observed_at: at,
      outlet_temperature_c: typeof temperature === 'number' && Number.isFinite(temperature) ? temperature : null,
      rotation_rpm: Number.isFinite(row.rotation_rpm) && row.rotation_rpm >= 0 ? row.rotation_rpm : null,
      rotation_quality: row.rotation_quality || (Number.isFinite(row.rotation_rpm) ? 'ok' : 'missing'),
      ac_on: typeof row.ac_on === 'boolean' ? row.ac_on : null, operating_mode: row.operating_mode || null };
    liveMeasurements.set(id, sample);
    if (row.aircon_id && row.control_snapshot) rememberAirconObservation({ id: row.aircon_id, ...window.EcoTrackAirconState?.parseAirconSnapshot(row.control_snapshot) });
    if (page === 'telemetry' && loaded && !document.hidden) renderFleet();
  }
  function rememberAirconObservation(row) {
    if (!row?.id) return;
    const api = window.EcoTrackAirconState, previous = liveAircons.get(row.id) || {}, next = { ...previous };
    const validTime = value => Number.isFinite(Date.parse(value || '')) && Date.parse(value) <= Date.now() + 5000;
    if (Object.hasOwn(row, 'configured_state') && (!previous.updated || validTime(row.updated) && Date.parse(row.updated) >= Date.parse(previous.updated))) next.configured_state = api?.parseAirconSnapshot(row.configured_state);
    if (validTime(row.updated) && Date.parse(row.updated) >= (Date.parse(previous.updated || '') || 0)) next.updated = row.updated;
    for (const [field, at] of [['desired_state', 'commanded_at'], ['reported_state', 'reported_at'], ['observed_remote_state', 'observed_remote_at']]) {
      if (Object.hasOwn(row, field) && validTime(row[at]) && (!previous[at] || Date.parse(row[at]) >= Date.parse(previous[at]))) {
        next[field] = api?.parseAirconSnapshot(row[field]); next[at] = row[at];
        if (field === 'observed_remote_state') next.observed_remote_field_at = row.observed_remote_field_at;
      }
    }
    liveAircons.set(row.id, next);
  }
  function controlSnapshot(node) {
    const api = window.EcoTrackAirconState;
    const recorded = api?.parseAirconSnapshot(node.latest?.control_snapshot);
    if (recorded && node.aircon_id) rememberAirconObservation({id:node.aircon_id, ...recorded});
    const identity = node.cloud_node_id || (node.registry_only ? node.id.replace(/^registry:/, '') : '');
    const hardware = heartbeats.get(identity), previous = liveAircons.get(node.aircon_id) || {};
    const snapshot = { ...previous, ...api?.remoteObservation(hardware?.latest_ir, hardware?.last_seen, previous) };
    if (node.aircon_id) liveAircons.set(node.aircon_id, snapshot);
    return snapshot;
  }
  function settingSource(source) {
    return ({requested:'Requested setting', reported:'Device-reported setting', remote:'Remote-observed setting', configured:'Configured setting', telemetry:'Recorded setting'})[source] || 'Setting not reported';
  }
  function settingLabel(source, field) {
    const prefix = ({requested:'Requested', reported:'Reported', remote:'Remote-observed', configured:'Configured', telemetry:'Recorded'})[source];
    return prefix ? prefix + ' ' + field : field[0].toUpperCase() + field.slice(1);
  }
  function targetSetting(node) {
    const snapshot = controlSnapshot(node), api = window.EcoTrackAirconState;
    const selected = api?.selectSettings(snapshot), value = selected?.state?.temp;
    const source = selected?.field_sources?.temp;
    const at = source === 'remote' ? snapshot.observed_remote_field_at?.temp || snapshot.observed_remote_at : source === 'reported' ? snapshot.reported_at : source === 'requested' ? snapshot.commanded_at : null;
    return {value:typeof value === 'number' && Number.isFinite(value) ? value : null, at, source};
  }
  function presentLiveNode(node) {
    const id = node.cloud_node_id || (node.registry_only ? node.id.replace(/^registry:/, '') : '');
    const rawConfig = liveNodeValues.get(id);
    if (rawConfig && Object.prototype.hasOwnProperty.call(rawConfig, 'sensor_config')) node = { ...node, sensor_config: rawConfig.sensor_config };
    const sample = liveMeasurements.get(id), localTime = Date.parse(node.latest?.observed_at || '');
    if (!sample || Date.parse(sample.observed_at) < localTime) {
      const raw = liveNodeValues.get(id);
      if (Number.isFinite(localTime) || !raw) return node;
      return { ...node, latest: { ...node.latest, observed_at: null, outlet_temperature_c: raw.temp,
        rotation_rpm: raw.rotation_rpm }, fresh: false, status: 'No measurement time' };
    }
    const age = (Date.now() - Date.parse(sample.observed_at)) / 1000;
    const interval = node.expected_interval_seconds || node.sensor_schedule?.interval_seconds;
    const fresh = age >= -5 && age <= (interval ? Math.max(15, interval * 3) : 45);
    return { ...node, latest: sample, fresh, live_cloud: true, status: fresh ? 'Reporting' : 'Stale' };
  }
  function modeSetting(node) {
    // A selected mode is a setting; independent power feedback remains separate.
    const selected = window.EcoTrackAirconState?.selectSettings(controlSnapshot(node));
    const normalize = value => typeof value === 'string' ? value.trim().toLowerCase().replace(/[ -]+/g, '_') : '';
    const labels = {cool:'Cool', fan:'Fan Only', fan_only:'Fan Only', heat:'Heat', dry:'Dry', auto:'Auto', off:'Off'};
    const value = labels[normalize(selected?.state?.mode)];
    if (value) return {value, source:selected.field_sources?.mode};
    const recorded = (available || node.live_cloud) && node.fresh ? labels[normalize(node.latest?.operating_mode)] : null;
    return {value:recorded || 'Not reported', source:recorded ? 'telemetry' : null};
  }

  function empty(title, text) { return `<div class="sensor-empty"><strong>${esc(title)}</strong><p>${esc(text)}</p></div>`; }
  function chartMarkup(id, title, note) { return `<section class="sensor-panel glass-surface glass-card"><h2>${title}</h2><p>${note}</p><div class="sensor-chart"><canvas id="${id}" role="img" aria-label="${title}"></canvas><div id="${id}Empty" class="sensor-chart-empty">No measured readings in this window.</div></div></section>`; }
  function connection(node) {
    const identity = node.cloud_node_id || (node.registry_only ? node.id.replace(/^registry:/, '') : '');
    const heartbeat = heartbeats.get(identity), seen = Date.parse(heartbeat?.last_seen || '');
    const sleeping = Date.parse(heartbeat?.sleeping_until || '') > Date.now();
    return { heartbeat, label: sleeping ? 'Sleeping' : Number.isFinite(seen) ?
      (Date.now() - seen >= -5000 && Date.now() - seen <= 45000 ? 'Connected' : 'Offline') : 'Connection unverified' };
  }
  function registryEvent(table,event) {
    if (table === 'nodes') rememberCloudReading(table, event);
    if (table === 'aircons') {
      rememberAirconObservation(event.new);
      if (loaded && !document.hidden) {
        if (page === 'telemetry') renderFleet();
        if (page === 'logs') renderAcActive();
      }
    }
    const row = event.new, id = row?.id || event.old?.id;
    if (event.eventType !== 'DELETE' && id && registryMetadata.get(table + ':' + id) === registryFingerprint(table,row)) return;
    registrySyncAt = 0; locationsChecked = 0;
    if (!document.hidden) void refresh({poll:true});
  }
  async function refreshHeartbeats({force = false} = {}) {
    const client = window.supabaseClient;
    if (!client?.from) return;
    const ids = [...new Set([...nodes.map(node => node.cloud_node_id), ...registryDevices.map(node => node.id.replace(/^registry:/, ''))].filter(Boolean))].sort();
    const account = window.EcoDataBus?._sessionScope() || '';
    const scope = account + ':' + ids.join(',');
    if (scope === heartbeatScope && (heartbeatInFlight || !force && Date.now() - heartbeatChecked < 2000)) return;
    if (account !== heartbeatAccount) {
      heartbeats.clear(); liveMeasurements.clear(); liveNodeValues.clear(); liveAircons.clear();
      if (heartbeatChannel) client.removeChannel?.(heartbeatChannel);
      heartbeatChannel = null; heartbeatAccount = account;
    }
    heartbeatScope = scope; heartbeatChecked = Date.now(); heartbeatIDs = new Set(ids);
    for (const id of heartbeats.keys()) if (!heartbeatIDs.has(id)) heartbeats.delete(id);
    heartbeatController?.abort();
    const abort = new AbortController(); heartbeatController = abort;
    const timer = setTimeout(() => abort.abort(), 8000);
    if (!ids.length) { clearTimeout(timer); return; }
    heartbeatInFlight = true;
    try {
      for (let index = 0; index < ids.length; index += 100) {
        const batch = ids.slice(index, index + 100);
        const queries = [
          client.from('ecotrack_device_state').select('node_id,last_seen,sleeping_until,latest_ir,applied_config,capabilities').in('node_id', batch),
          client.from('nodes').select('id,temp,rotation_rpm,updated,sensor_config').in('id', batch),
          client.from('telemetry').select('node_id,aircon_id,temperature,rotation_rpm,rotation_quality,observed_at,ac_on,control_snapshot')
            .in('node_id', batch).not('observed_at', 'is', null).order('observed_at', {ascending:false}).limit(500),
          client.from('aircons').select('*').in('id', [...new Set([...nodes, ...registryDevices].filter(node => batch.includes(node.cloud_node_id || node.id.replace(/^registry:/,''))).map(node => node.aircon_id).filter(Boolean))]),
        ];
        const current = () => !abort.signal.aborted && heartbeatScope === scope && account === (window.EcoDataBus?._sessionScope() || '');
        await Promise.allSettled(queries.map(async (query, index) => {
          const result = await (query.abortSignal ? query.abortSignal(abort.signal) : query);
          if (!current() || result.error) return;
          const rows = result.data || [];
          if (index === 0) for (const row of rows) {
            if (heartbeatIDs.has(row.node_id) && window.EcoTrackBattery.acceptHeartbeat(row, heartbeats.get(row.node_id))) heartbeats.set(row.node_id, row);
          }
          if (index === 1) for (const row of rows) rememberCloudReading('nodes', {new:row});
          if (index === 3) for (const row of rows) rememberAirconObservation(row);
          if (index !== 2) return;
          const seen = new Set();
          for (const row of rows) if (!seen.has(row.node_id)) { seen.add(row.node_id); rememberCloudReading('telemetry', {new:row}); }
          const missing = batch.filter(id => !seen.has(id));
          for (let start = 0; start < missing.length; start += 10) {
            const recovered = await Promise.allSettled(missing.slice(start, start + 10).map(id => {
              const query = client.from('telemetry').select('node_id,aircon_id,temperature,rotation_rpm,rotation_quality,observed_at,ac_on,control_snapshot')
                .eq('node_id', id).not('observed_at', 'is', null).order('observed_at', {ascending:false}).limit(1);
              return query.abortSignal ? query.abortSignal(abort.signal) : query;
            }));
            if (!current()) return;
            for (const result of recovered) if (result.status === 'fulfilled' && !result.value.error) {
              for (const row of result.value.data || []) rememberCloudReading('telemetry', {new:row});
            }
          }
        }));
        if (!current()) return;
      }
      if (page === 'telemetry' && loaded) renderFleet();
      if (page === 'logs' && loaded && !document.hidden) renderAcActive();
      if (page === 'analytics' && loaded && !document.hidden) renderAnalytics();
    } catch (_) { /* Preserve original heartbeat times; an unavailable read is not a new heartbeat. */ }
    finally { clearTimeout(timer); if (heartbeatController === abort) heartbeatInFlight = false; }
    if (abort.signal.aborted || heartbeatScope !== scope || account !== (window.EcoDataBus?._sessionScope() || '')) return;
    if (!heartbeatChannel && client.channel) {
      heartbeatChannel = client.channel('sensor-heartbeats-' + page)
        .on('postgres_changes', {event:'*',schema:'public',table:'ecotrack_device_state'}, event => {
          const row = event.new;
          if (account !== (window.EcoDataBus?._sessionScope() || '')) return;
          if (row?.node_id && heartbeatIDs.has(row.node_id) && window.EcoTrackBattery.acceptHeartbeat(row, heartbeats.get(row.node_id))) heartbeats.set(row.node_id, row);
          if (event.eventType === 'DELETE' && event.old?.node_id) heartbeats.delete(event.old.node_id);
          if (page === 'telemetry' && loaded && !document.hidden) renderFleet();
          if (page === 'logs' && loaded && !document.hidden) renderAcActive();
          if (page === 'analytics' && loaded && !document.hidden) renderAnalytics();
        })
        .on('postgres_changes', {event:'*',schema:'public',table:'nodes'}, event => { if (account === (window.EcoDataBus?._sessionScope() || '')) registryEvent('nodes',event); })
        .on('postgres_changes', {event:'*',schema:'public',table:'telemetry'}, event => { if (account === (window.EcoDataBus?._sessionScope() || '')) rememberCloudReading('telemetry',event); })
        .on('postgres_changes', {event:'*',schema:'public',table:'aircons'}, event => { if (account === (window.EcoDataBus?._sessionScope() || '')) registryEvent('aircons',event); })
        .on('postgres_changes', {event:'*',schema:'public',table:'rooms'}, event => { if (account === (window.EcoDataBus?._sessionScope() || '')) registryEvent('rooms',event); })
        .on('postgres_changes', {event:'*',schema:'public',table:'floors'}, event => { if (account === (window.EcoDataBus?._sessionScope() || '')) registryEvent('floors',event); })
        .on('postgres_changes', {event:'*',schema:'public',table:'buildings'}, event => { if (account === (window.EcoDataBus?._sessionScope() || '')) registryEvent('buildings',event); })
        .subscribe(status => { if (status === 'SUBSCRIBED') { heartbeatChecked = 0; } });
    }
  }
  function build() {
    if ($('sensorModel')) { const model=viewValue('model'); if(['extra_trees','random_forest','xgboost'].includes(model))$('sensorModel').value=model; }
    if (page === 'analytics') {
      const from = viewValue('sensorFrom','from'), through = viewValue('sensorThrough','through');
      $('sensorFrom').value = validDate(from) ? from : today(); $('sensorThrough').value = validDate(through) ? through : $('sensorFrom').value;
      if ($('sensorThrough').value < $('sensorFrom').value) $('sensorThrough').value = $('sensorFrom').value;
      $('sensorApp').innerHTML = '<div class="sensor-snapshots" id="sensorSnapshots"></div><div class="sensor-chart-grid">' + chartMarkup('sensorTempChart', 'AC target setpoint (°C)', 'Recorded setpoints and received IR · °C') + chartMarkup('sensorStateChart', 'AC Mode & Power Setting History', 'Recorded settings and received IR') + '</div>';
    } else if (page === 'logs') {
      for (const [id,param] of [['sensorTimeStart','start_time'],['sensorTimeEnd','end_time']]) {
        const value = viewValue(id,param); if (typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)) $(id).value = value;
      }
      const filterLayout = window.matchMedia('(max-width:760px)');
      const fitFilters = () => { $('historyFilters').open = !filterLayout.matches; };
      fitFilters();
      filterLayout.addEventListener('change', fitFilters);
      populateObservationDates();
      $('sensorApp').innerHTML = '<div class="sensor-forecast-space">' + $('sensorForecastTemplate').innerHTML + '</div><section class="eco-data-panel sensor-log-panel" aria-labelledby="sensorLogTitle"><div class="eco-table-toolbar"><h2 id="sensorLogTitle">Daily AC Controller Logs</h2><p>Recorded Aircon Control settings · UTC+08:00</p></div><div id="sensorLogTable"></div><div class="sensor-pagination eco-table-footer"><span class="sensor-status" id="sensorPageInfo"></span><div class="sensor-actions"><button type="button" class="sensor-button" id="sensorPrevious">Previous</button><button type="button" class="sensor-button primary" id="sensorNext">Next</button></div></div></section><p class="sensor-status sensor-export-status" id="sensorExportStatus" role="status" aria-live="polite"></p>';
    } else {
      $('sensorApp').innerHTML = `<div class="sensor-telemetry-layout"><aside class="eco-location-panel sensor-panel sensor-cabinet"><h2 class="eco-location-title">${sensorIcon('location')}Location</h2><label class="sensor-location-picker">Location<select id="sensorLocationSelect" aria-label="Choose location"></select></label><div id="sensorLocations" class="eco-location-tree sensor-tree"></div></aside><section class="sensor-panel sensor-interface"><div class="sensor-panel-head"><h2 id="sensorInterfaceTitle">${sensorIcon('node')}AC Controller Interface</h2><span class="sensor-status" id="sensorCount"></span></div><div id="sensorFleet" class="sensor-interface-grid" tabindex="0" role="region" aria-label="AC controllers"></div></section></div>`;
    }
    $('sensorLocationSelect')?.addEventListener('change', event => {
      if (event.target.value === '-1') { locationFilter = null; renderLocations(); renderFleet(); }
      else $('sensorLocations').querySelector('[data-location-index="' + event.target.value + '"]')?.click();
    });
    for (const id of ['sensorModel', 'sensorSelect', 'sensorFrom', 'sensorThrough', 'sensorTimeStart', 'sensorTimeEnd']) $(id)?.addEventListener('change', () => {
      if (id === 'sensorSelect') pendingSensorId = '';
      if (page === 'logs' && id === 'sensorFrom' && $('sensorFrom').value) { observationDate = $('sensorFrom').value; populateObservationDates(); }
      pageNumber = 1; locationFilter = null; refresh();
    });
    $('sensorDateSelect')?.addEventListener('change', () => { observationDate = $('sensorDateSelect').value; $('sensorFrom').value = ''; pageNumber = 1; refresh(); });
    $('sensorClearTime')?.addEventListener('click', () => { $('sensorTimeStart').value = ''; $('sensorTimeEnd').value = ''; pageNumber = 1; refresh(); });
    document.querySelectorAll('[data-period]').forEach(button => button.addEventListener('click', () => {
      period = button.dataset.period; pageNumber = 1;
      document.querySelectorAll('[data-period]').forEach(item => { item.setAttribute('aria-pressed', String(item === button)); item.classList.toggle('active', item === button); });
      $('sensorLogTitle').textContent = period[0].toUpperCase() + period.slice(1) + ' AC Controller Logs'; populateObservationDates(); refresh();
    }));
    $('sensorPrevious')?.addEventListener('click', () => { if (pageNumber > 1) { pageNumber--; refresh(); } });
    $('sensorNext')?.addEventListener('click', () => { if (pageNumber * 50 < total) { pageNumber++; refresh(); } });
    document.querySelectorAll('[data-export]').forEach(button => button.addEventListener('click', () => exportLogs(button.dataset.export)));
    if (page === 'logs') {
      window.EcoTrackForecastNavigation?.mount();
      for (const [id, step] of [['energyIntervalPrevious', -1], ['energyIntervalNext', 1]]) {
        $(id).addEventListener('click', () => {
          const detail = energy?.log_intervals;
          if (!detail) return;
          intervalPage = detail.page + step;
          refresh();
        });
      }
      $('historyChartUnit').addEventListener('change', renderEnergy);
      $('expandEnergyChart').addEventListener('click', () => openEnergyTimeChart());
      $('intervalDetails').addEventListener('toggle', () => { if ($('intervalDetails').open) renderEnergy(); });
    }
    document.querySelectorAll('[data-period]').forEach(button => { const active = button.dataset.period === period; button.setAttribute('aria-pressed',String(active)); button.classList.toggle('active',active); });
    if (page === 'logs') $('sensorLogTitle').textContent = period[0].toUpperCase() + period.slice(1) + ' AC Controller Logs';
  }
  function populateObservationDates() {
    const select = $('sensorDateSelect'); if (!select) return;
    const choices = new Map();
    for (let i = 0; i < 7; i++) { const date = new Date(today() + 'T12:00:00Z'); if (period === 'monthly') date.setUTCMonth(date.getUTCMonth() - i, 1); else date.setUTCDate(date.getUTCDate() - i * (period === 'weekly' ? 7 : 1)); const key = date.toISOString().slice(0, 10); choices.set(key, key); }
    choices.set(observationDate, observationDate);
    const label = key => {
      const value = new Date(key + 'T12:00:00Z'), format = { month: 'long', year: 'numeric', timeZone: 'UTC' };
      if (period === 'daily') format.day = 'numeric';
      if (period === 'weekly') { value.setUTCDate(value.getUTCDate() - (value.getUTCDay() + 6) % 7); format.day = 'numeric'; return 'Week of ' + value.toLocaleDateString('en-US', format); }
      return value.toLocaleDateString('en-US', format);
    };
    const seen = new Set();
    select.innerHTML = [...choices.keys()].sort().reverse().filter(key => { const name = label(key); if (key !== observationDate && name === label(observationDate) || seen.has(name)) return false; seen.add(name); return true; }).map(key => `<option value="${key}">${esc(label(key))}</option>`).join('');
    select.value = observationDate;
  }
  function populate() {
    const select = $('sensorSelect'); if (!select) return;
    const previous = pendingSensorId || select.value;
    const devices = filterDevices();
    const missing = previous && !devices.some(node => node.id === previous);
    const previousLabel = select.selectedOptions[0]?.textContent?.replace(/ \(Unavailable\)$/, '') || 'Selected AC controller';
    const options = '<option value="">All AC Controllers</option>' + devices.map(node => `<option value="${esc(node.id)}">${esc(deviceLabel(node.name))} · ${esc(node.aircon_name)}</option>`).join('')
      + (missing && !pendingSensorId ? `<option value="${esc(previous)}">${esc(previousLabel)} (Unavailable)</option>` : '');
    if (select.dataset.sensorOptions !== options) { select.innerHTML = options; select.dataset.sensorOptions = options; }
    select.value = missing && pendingSensorId ? '' : previous;
    if ($('sensorActiveCount')) $('sensorActiveCount').textContent = available ? String(nodes.filter(node => node.fresh && node.active).length) : '—';
  }
  function renderLocations() {
    const container = $('sensorLocations'); if (!container) return;
    const groups = new Map();
    locationRegistry.rooms.forEach(room => {
      const floor = locationRegistry.floors.find(item => item.id === room.floor_id), building = locationRegistry.buildings.find(item => item.id === (floor?.building_id || room.building_id));
      if (room.name && floor?.name && building?.name) groups.set([building.name, floor.name, room.name].join(' · '), 0);
    });
    telemetryDevices().forEach(node => groups.set(node.location || '', (groups.get(node.location || '') || 0) + 1));
    if (loaded && locationFilter !== null && !groups.has(locationFilter)) locationFilter = null;
    const tree = new Map();
    [...groups].forEach(([location, count], index) => {
      const parts = location.split('·').map(part => part.trim()).filter(Boolean);
      if (!parts.length) return;
      let branch = tree;
      parts.forEach((part, depth) => { if (!branch.has(part)) branch.set(part, { children: new Map(), leaves: [] }); const item = branch.get(part); if (depth === parts.length - 1) item.leaves.push({ location, count, index }); branch = item.children; });
    });
    const draw = (branch, depth = 0) => [...branch].map(([name, item]) => item.children.size ? `<details class="sensor-location-level-${depth} ${depth === 0 ? 'eco-location-building-group' : 'eco-location-floor'}" open><summary class="${depth === 0 ? 'eco-location-building' : 'eco-location-floor-heading'}">${depth === 0 ? sensorIcon('building') : sensorIcon('floor')}${esc(name)}</summary><div class="${depth === 0 ? 'eco-location-floors' : 'eco-location-rooms'}">${item.leaves.map(leaf => locationButton(name, leaf)).join('')}${draw(item.children, depth + 1)}</div></details>` : item.leaves.map(leaf => locationButton(name, leaf)).join('')).join('');
    const locationButton = (name, leaf) => `<button type="button" class="eco-location-room" data-location-index="${leaf.index}" aria-pressed="${locationFilter === leaf.location}"><span>${esc(name)}</span><small>${leaf.count} AC controller${leaf.count === 1 ? '' : 's'}</small></button>`;
    container.innerHTML = draw(tree) + (!tree.size ? '<p class="sensor-note">No locations yet</p>' : '');
    const locationSelect = $('sensorLocationSelect');
    if (locationSelect) {
      locationSelect.innerHTML = '<option value="-1">All locations</option>' + [...groups.keys()].map((location, index) => `<option value="${index}">${esc(location || 'Unassigned location')}</option>`).join('');
      locationSelect.value = String(locationFilter === null ? -1 : [...groups.keys()].indexOf(locationFilter));
    }
    container.querySelectorAll('button').forEach(button => button.addEventListener('click', () => {
      locationFilter = button.dataset.locationIndex === '-1' ? null : [...groups.keys()][Number(button.dataset.locationIndex)];
      if ($('sensorSelect')) $('sensorSelect').value = ''; renderLocations(); renderFleet();
    }));
  }
  function refreshLocations({ renderNow = true } = {}) {
    if (registryTask || !window.electron?.invoke) return registryTask;
    const account = window.EcoDataBus?._sessionScope();
    let timer;
    registryTask = Promise.race([window.electron.invoke('scheduler-fetch-data'), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Location registry unavailable')), 5000); })])
      .then(result => {
        if (!result?.success || account !== window.EcoDataBus?._sessionScope()) return;
        for (const field of ['buildings', 'floors', 'rooms']) {
          if (Array.isArray(result[field])) locationRegistry[field] = result[field];
        }
        readRegistryDevices(result);
        if (!renderNow) return;
        if (page === 'telemetry') { renderLocations(); renderFleet(); }
        else render();
      })
      .catch(() => {}).finally(() => { clearTimeout(timer); registryTask = null; });
    return registryTask;
  }
  function sensorIcon(name) {
    const paths = { location: '<path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="3"/>', node: '<rect x="5" y="3" width="14" height="18" rx="3"/><path d="M9 7h6M9 11h6M11 17h2"/>', temperature: '<path d="M14 14.8V5a2 2 0 0 0-4 0v9.8a4 4 0 1 0 4 0Z"/><path d="M12 9v9"/>', fan: '<path d="M4 19a10 10 0 1 1 16 0M12 13l4-4M5 19h14"/>', cool: '<path d="M12 2v20M3 7l18 10M3 17 21 7M8 4l4 4 4-4M8 20l4-4 4 4"/>', clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>' };
    paths.building = '<path d="M3 21V8l9-6 9 6v13H3Z"/><path d="M9 21V11h6v10"/>';
    paths.floor = '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 12h16"/>';
    return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || paths.node}</svg>`;
  }
  function attentionReason(node) {
    const transport = connection(node).label;
    if (transport === 'Sleeping') return '';
    if (transport === 'Offline') return 'Device offline';
    if (node.device_mode === 'controller') return '';
    if (!available) return 'Readings unavailable';
    if (!node.latest) return 'Awaiting readings';
    if (!node.fresh) return 'No recent readings';
    if (['fault','missing','out_of_range'].includes(node.latest.temperature_quality)) return 'AC controller reading needs checking';
    return '';
  }
  function intervalLabel(seconds) {
    if (!Number.isFinite(seconds)) return 'Not set';
    return seconds < 60 ? num(seconds, 0) + ' sec' : num(seconds / 60, 2).replace(/\.?0+$/, '') + ' min';
  }
  function blowerSetting(node) {
    const selected = window.EcoTrackAirconState?.selectSettings(controlSnapshot(node), new Date().toISOString());
    const fan = typeof selected?.state?.fan === 'string' ? selected.state.fan.trim() : '';
    return { value: fan ? fan[0].toUpperCase() + fan.slice(1).toLowerCase() : '', source: selected?.field_sources?.fan };
  }
  function blowerDetail(node) {
    const fan = blowerSetting(node);
    return fan.value ? settingLabel(fan.source, 'fan') + ': ' + fan.value : 'Fan setting not reported';
  }
  function cardAcState(node, live) {
    if (live && typeof node.latest?.ac_on === 'boolean') return node.latest.ac_on ? 'ON' : 'OFF';
    const api = window.EcoTrackAirconState;
    if (!node.aircon_id || !api) return 'Unknown';
    const snapshot = controlSnapshot(node), cutoff = new Date().toISOString();
    const { field_sources } = api.selectSettings(snapshot, cutoff);
    const source = {
      requested: { label: 'Requested', at: snapshot.commanded_at },
      reported: { label: 'Last reported', at: snapshot.reported_at },
      remote: { label: 'Remote', at: snapshot.observed_remote_field_at?.power || snapshot.observed_remote_at }
    }[field_sources.power];
    if (!source || !Number.isFinite(Date.parse(source.at || ''))) return 'Unknown';
    const { powerLabel } = api.displaySettings(snapshot, cutoff);
    return powerLabel === '—' ? 'Unknown' : source.label + ' ' + powerLabel;
  }
  function sensorCard(node) {
    const readingsAvailable = available || node.live_cloud;
    const live = readingsAvailable && node.fresh, sample = node.latest, transport = connection(node), monitoring = node.device_mode !== 'controller', attention = attentionReason(node);
    const observed = Date.parse(sample?.observed_at || '');
    const hasMeasurementTime = monitoring && Number.isFinite(observed) && observed <= Date.now() + 5000;
    const measurementStatus = !monitoring ? 'Controlling only' : !readingsAvailable ? 'Readings unavailable' :
      !hasMeasurementTime ? 'No readings' : !live ? 'Measurements: Stale' :
      attention === 'AC controller reading needs checking' ? 'Check readings' : '';
    const target = targetSetting(node), mode = modeSetting(node);
    const temperature = Number.isFinite(target.value)
      ? `<strong><span>${num(target.value, 0)}</span><small>°C</small></strong><small class="sensor-note">${esc(settingSource(target.source))}</small>`
      : '<strong title="Setpoint unavailable">—</strong>';
    const fan = monitoring ? blowerSetting(node) : {};
    const fanNote = fan.value ? settingLabel(fan.source, 'fan') + ': ' + fan.value : 'Fan setting not reported';
    return `<article class="sensor-node sensor-telemetry-card" data-needs-attention="${Boolean(attention)}">
      <div class="sensor-node-top">
        <h3>${esc(deviceLabel(node.name))}</h3>
        <p class="sensor-node-asset">${esc(node.aircon_name)}</p>
        <div class="sensor-node-badges"><span>Controller connection</span>${badge(transport.label, transport.label === 'Connected' ? 'good' : transport.label === 'Offline' ? 'warn' : '')}</div>
        ${monitoring && mode.source ? `<div class="sensor-mode-tile"><span class="sensor-setting-label">${esc(settingLabel(mode.source, 'mode'))}</span><b>${esc(mode.value)}</b></div>` : ''}
      </div>
      <div class="sensor-reading-status"><span>Last measured reading</span> ${measurementStatus ? badge(measurementStatus) : ''}${hasMeasurementTime ? `<p class="sensor-measured">${sensorIcon('clock')}Measured: ${esc(stamp(sample.observed_at))}</p>` : ''}</div>
      <div class="sensor-node-metrics">
        <div class="sensor-metric temperature">${sensorIcon('temperature')}<span>AC target setpoint</span>${temperature}</div>
        ${monitoring ? `<div class="sensor-metric">${sensorIcon('fan')}<span>Fan setting</span><strong title="${esc(fanNote)}">${esc(fan.value || '—')}</strong></div>` : ''}
      </div>
      ${monitoring ? `<div class="sensor-ac-status">
        <div class="sensor-power-row"><span>Measured AC power</span>${state(sample, live)}</div>
        ${cardAcState(node, live && hasMeasurementTime).includes(' ') ? '<div class="sensor-power-row"><span>Last power setting</span>'+badge(cardAcState(node, live && hasMeasurementTime))+'</div>' : ''}
      </div>` : '<p class="sensor-controller-note sensor-note">This device controls the AC. Monitoring readings are not expected.</p>'}
      <footer><button type="button" class="sensor-detail-button" data-sensor-detail="${esc(node.id)}" aria-label="View details for ${esc(deviceLabel(node.name))}">Details →</button></footer>
    </article>`;
  }
  function renderFleet() {
    const scoped = telemetryDevices().filter(node => locationFilter === null || node.location === locationFilter);
    const list = scoped.sort((a,b) => Boolean(attentionReason(b)) - Boolean(attentionReason(a)));
    $('sensorCount').textContent = loaded ? `${list.length} device${list.length === 1 ? '' : 's'}` : '';
    $('sensorCount').title = 'Devices in this location';
    const fleet = $('sensorFleet'), location = locationFilter || '';
    const scrollTop = fleetPosition.location === location ? fleetPosition.top : 0;
    fleetPosition = {location, top:scrollTop};
    fleet.dataset.location = location; fleet.classList.toggle('has-devices', list.length > 0);
    $('sensorInterfaceTitle').innerHTML = sensorIcon('node') + esc(locationFilter ? locationFilter.split('·').at(-1).trim() : 'All devices');
    let noDevices;
    if (!loaded && !available) noDevices = empty('Local readings unavailable', 'Start or reconnect the EcoTrack local service, then retry.') + '<button type="button" class="sensor-button" data-sensor-retry>Retry</button>';
    else noDevices = empty(locationFilter ? 'No devices in this location' : 'No registered devices', 'Register an AC controller, assign it to this location, or choose another room.') + '<div class="sensor-empty-actions"><a class="sensor-button primary" href="nodes.html">Register AC controller</a>' + (locationFilter ? '<button type="button" class="sensor-button" data-show-all-locations>Show all locations</button>' : '') + '</div>';
    fleet.innerHTML = list.length ? list.map(sensorCard).join('') : '<div class="sensor-fleet-empty">' + noDevices + '</div>';
    fleet.scrollTop = scrollTop;
    fleet.querySelectorAll('[data-sensor-detail]').forEach(button => button.addEventListener('click', () => openSensorDetails(button.dataset.sensorDetail)));
    fleet.querySelector('[data-show-all-locations]')?.addEventListener('click', () => { locationFilter = null; renderLocations(); renderFleet(); });
    fleet.querySelector('[data-sensor-retry]')?.addEventListener('click', () => refresh());
    refreshOpenSensorDetails();
  }
  function sensorDetailsContent(node) {
    const sample = node.latest, live = (available || node.live_cloud) && node.fresh;
    const target = targetSetting(node), mode = modeSetting(node);
    const deviceType=({monitoring:'Monitoring Only',controller:'Controlling Only',both:'Monitoring and Controlling'})[node.device_mode] || 'Monitoring Only';
    const rows = [['Aircon', node.aircon_name], ['Type', node.aircon_type || 'Unavailable'], ['Location', node.location || 'Unassigned'], ['AC target setpoint', Number.isFinite(target.value) ? num(target.value, 0) + ' °C' : 'Unavailable'], ['Setpoint source', settingSource(target.source)], ['Setpoint updated', stamp(target.at)], ['Fan setting', blowerDetail(node)], [settingLabel(mode.source, 'mode'), mode.value], ['Power feedback', !live || sample?.ac_on == null ? 'Unknown' : sample.ac_on ? 'Confirmed ON' : 'Confirmed OFF'], ['Device connection', connection(node).label], ['Last heartbeat', stamp(connection(node).heartbeat?.last_seen)], ['Measurement updated', stamp(sample?.observed_at)], ['Signal', live && Number.isFinite(sample?.rssi_dbm) ? num(sample.rssi_dbm, 0) + ' dBm' : 'Unavailable'], ['Battery', live && Number.isFinite(sample?.battery_voltage) ? num(sample.battery_voltage, 2) + ' V' : 'Unavailable'], ['Requested wake time', node.sensor_schedule?.wake_time || 'Not set'], ['Requested sleep time', node.sensor_schedule?.sleep_time || 'Not set'], ['Requested interval', intervalLabel(node.sensor_schedule?.interval_seconds)], ['Device type', deviceType], ['Device ID', deviceLabel(node.id.replace(/^registry:/,''))]];
    const battery = window.EcoTrackBattery?.read(connection(node).heartbeat);
    return '<dl class="sensor-detail-list">' + rows.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${label === 'Battery' && battery ? window.EcoTrackBattery.markup(battery) : esc(value)}</dd></div>`).join('') + '</dl>';
  }
  function openSensorDetails(id) {
    const node = telemetryDevices().find(item => item.id === id); if (!node) return;
    openDialog(deviceLabel(node.name), sensorDetailsContent(node)); liveDetailId = id;
  }
  function refreshOpenSensorDetails() {
    if (!liveDetailId || !$('sensorDialog')?.open) return;
    const node = telemetryDevices().find(item => item.id === liveDetailId);
    const list = $('sensorDialog').querySelector('.sensor-detail-list');
    if (node && list) { list.outerHTML = sensorDetailsContent(node); $('sensorDialogTitle').textContent = deviceLabel(node.name); }
  }
  function stat(label, value, note) { return `<section class="sensor-stat glass-surface glass-card"><h2>${label}</h2><strong>${esc(value)}</strong><small>${esc(note)}</small></section>`; }
  function receivedAnalyticsSettings(params) {
    const from = Date.parse(params.get('from')), to = Date.parse(params.get('to'));
    const filter = params.get('node_id');
    const chosen = filter ? nodes.find(node => node.id === filter && node.active) : null;
    const readings = {temp: [], mode: [], power: []};
    if (filter && !chosen) return readings;
    const included = new Set();
    for (const node of [...registryDevices, ...nodes]) {
      if (!node.active || !node.aircon_id || (chosen && node.aircon_id !== chosen.aircon_id)) continue;
      const id = node.cloud_node_id || (node.registry_only ? node.id.slice('registry:'.length) : '');
      if (!id || included.has(id)) continue;
      included.add(id);
      const hardware = heartbeats.get(id);
      if (hardware?.capabilities?.ir_receiver !== true) continue;
      const capture = window.EcoTrackAirconState?.remoteObservation(hardware.latest_ir);
      for (const field of Object.keys(readings)) {
        const value = capture?.observed_remote_state?.[field];
        const x = Date.parse(capture?.observed_remote_field_at?.[field] || capture?.observed_remote_at || '');
        if (value != null && x >= from && x < to && x <= Date.now()) {
          readings[field].push({x, value, device: deviceLabel(node.name)});
        }
      }
    }
    for (const list of Object.values(readings)) list.sort((a, b) => a.x - b.x);
    return readings;
  }
  function renderAnalytics() {
    let params;
    try { params = query(); } catch (_) { return; }
    const received = receivedAnalyticsSettings(params);
    renderStats(received.temp.at(-1));
    chart('sensorTempChart', 'target_temperature_c', '#06b6d4', '°C', params, received);
    chart('sensorStateChart', 'power_setting', '', '', params, received);
  }
  function renderStats(latest) {
    const avg = stats?.target_temperature_avg, hours = stats?.observed_unit_hours;
    const temperature = Number.isFinite(avg)
      ? stat('Avg Temp', num(avg, 0) + ' °C', 'Recorded AC target setpoint')
      : latest ? stat('Latest IR Setpoint', num(latest.value, 0) + ' °C', latest.device)
      : stat('Avg Temp', '—', 'Recorded AC target setpoint');
    const intervals = !stats?.sample_count || !Number.isFinite(hours) ? 'Unavailable'
      : hours > 0 && hours < 1 / 60 ? num(hours * 3600, 0) + ' s' : num(hours, hours > 0 ? 2 : 0) + ' h';
    $('sensorSnapshots').innerHTML = temperature
      + stat('Recorded Samples', stats ? String(stats.sample_count) : 'Unavailable', 'Timestamped observations in this period')
      + stat('Observed Intervals', intervals, 'Recorded cadence · missing gaps excluded');
  }
  function tariff() { const value = (window.EcoTrackAccountStorage || localStorage).getItem('ecoTrack_tariff_rate'); const rate = value === null ? NaN : Number(value); return Number.isFinite(rate) && rate >= 0 ? rate : null; }
  function renderAcActive() {
    const selectedDevice = $('sensorSelect').value;
    const powers = new Map();
    for (const node of filterDevices()) {
      if (!node.aircon_id || selectedDevice && node.id !== selectedDevice) continue;
      const power = window.EcoTrackAirconState?.displaySettings(controlSnapshot(node)).power ?? null;
      if (power !== null || !powers.has(node.aircon_id)) powers.set(node.aircon_id, power);
    }
    const settings = [...powers.values()];
    const on = settings.filter(power => power === true).length;
    const off = settings.filter(power => power === false).length;
    const known = on + off;
    const ready = loaded || registryDevices.length > 0;
    $('kpiActiveUnits').textContent = known || ready && !settings.length ? String(on) : '—';
    $('kpiTotalUnits').textContent = ready ? '/' + settings.length : '';
    $('kpiIdleUnits').textContent = known || ready && !settings.length ? String(off) : '—';
    $('kpiFleetStatusLabel').textContent = ready ? 'Current Aircon Control settings' : 'Loading Aircon Control settings…';
  }
  function renderEnergy() {
    const set = (id, value) => { if ($(id)) $(id).textContent = value; };
    const rate = tariff();
    const usable = energy?.available && Number.isFinite(energy.energy_kwh), cost = usable && rate !== null ? energy.energy_kwh * rate : null;
    $('sensorApp').dataset.energyModel=energy?.model || '';
    const missing = !available ? 'Reconnect to the local backend.' : energy?.reason || 'Waiting for eligible recorded AC readings.';
    set('kpiEnergyLabel', 'ESTIMATED ENERGY'); set('kpiEnergyVal', usable ? num(energy.energy_kwh, 3) : '—'); $('kpiEnergyVal').style.fontSize = usable ? '' : '23px'; $('kpiEnergyUnit').hidden = !usable;
    set('kpiEnergyTrend', 'Model output'); set('kpiEnergyTrendLabel', usable && Number.isFinite(energy.estimated_unit_hours) ? num(energy.estimated_unit_hours,2)+' AC unit-h covered' : 'Awaiting readings');
    $('kpiEnergyVal').title = energy?.reason || 'Waiting for eligible recorded AC readings.';
    set('kpiAvgLoad', usable ? num(energy.average_power_kw,3)+' kW / AC' : '—'); set('kpiCostLabel', 'ESTIMATED COST'); set('kpiCostVal', cost === null ? '—' : '₱'+num(cost,2)); $('kpiCostVal').style.fontSize = cost === null ? '23px' : '';
    set('kpiCostTrend', rate === null ? 'Set tariff' : ''); set('kpiCostTrendLabel', rate === null ? '' : 'Energy × tariff');
    set('kpiCostRate', rate === null ? 'Not configured' : `₱${num(rate, 2)} / kWh`);
    set('headerTariffDisplay', rate === null ? 'Not configured' : `₱${num(rate, 2)} / kWh`);
    window.EcoTrackFutureCost?.notify();
    if(page==='logs') {
      const params=query();
      window.EcoTrackEnergyBudget?.update({energy,tariff:rate,devices:filterDevices().filter(node=>!$('sensorSelect').value || node.id===$('sensorSelect').value),filters:Object.fromEntries(params),period,fresh:energyFresh && available && energySelection===params.toString()});
    }
    try {
      const params = query();
      const dateLabel = value => new Intl.DateTimeFormat('en-SG', {timeZone:'Asia/Singapore',day:'numeric',month:'short',year:'numeric'}).format(new Date(value));
      const from = dateLabel(params.get('from')), through = dateLabel(Date.parse(params.get('to')) - 1);
      set('forecastSelectionLabel', (from === through ? from : from + ' – ' + through) + ' · ' + ($('sensorSelect').selectedOptions[0]?.textContent || 'All AC Controllers') + ' · UTC+08:00');
    } catch (_) { set('forecastSelectionLabel', 'Selected observation period · UTC+08:00'); }
    renderAcActive();
    renderHistoricalChart(usable, rate, missing);
    const selection = query();
    const prior = window.EcoTrackEnergyComparison.previousQuery(selection, period);
    const date = new Intl.DateTimeFormat('en-SG', {timeZone:'Asia/Singapore', day:'numeric', month:'short', year:'numeric'});
    const rows = [[selection, energy], [prior, previousEnergy]].map(([range, estimate]) => {
      const first = date.format(Date.parse(range.get('from')));
      const last = date.format(Date.parse(range.get('to')) - 1);
      const label = first === last ? first : first + ' – ' + last;
      const total = estimate?.available && Number.isFinite(estimate.energy_kwh) ? estimate.energy_kwh : null;
      const hours = estimate?.estimated_unit_hours;
      if (total === null) return '<tr><th scope="row">'+label+'</th><td colspan="3">'+esc(estimate?.reason || 'No eligible readings')+'</td></tr>';
      return '<tr><th scope="row">'+label+'</th><td>'+num(total,3)+'</td><td>'+num(hours,2)+'</td><td>'+
        (Number.isFinite(hours) && hours > 0 ? num(total/hours,3) : '—')+'</td></tr>';
    });
    $('periodComparisonRows').innerHTML = rows.join('');
  }

  function openEnergyTimeChart() {
    const first = energy?.chart_intervals?.items?.[0] || energy?.points?.find(item => Number.isFinite(item.energy_kwh));
    $('expandEnergyChart').focus({preventScroll:true});
    const {dialog} = openReferenceDialog('energyTimeTemplate', 'energyTimeTitle');
    dialog.classList.add('energy-time-dialog');
    window.EcoTrackEnergyComparison.openTimeChart(dialog, query(), Date.parse(first?.observed_at), $('historyChartUnit').value, tariff(), request);
  }

  function renderHistoricalChart(usable, rate, missing) {
    const pesos = $('historyChartUnit').value === 'php';
    const unit = pesos ? '₱' : 'kWh';
    const detail = energy?.log_intervals;
    const trend = energy?.chart_intervals;
    const points = usable ? (trend?.items || energy.points || []) : [];
    $('energyIntervalPages').hidden = !detail || detail.total <= detail.page_size;
    if (detail) {
      const first = (detail.page - 1) * detail.page_size;
      $('energyIntervalRange').textContent = detail.total ? 'Intervals '+(first+1)+'–'+(first+detail.items.length)+' of '+detail.total : '';
      $('energyIntervalPrevious').disabled = detail.page <= 1;
      $('energyIntervalNext').disabled = first + detail.items.length >= detail.total;
    }
    const show = points.some(point => Number.isFinite(point.energy_kwh)) && (!pesos || rate !== null);
    const label = pesos ? 'Estimated cost by interval' : 'Estimated energy by interval';
    $('forecastTrendTitle').textContent = label;
    const interval = energy?.bucket_seconds;
    const duration = Number.isFinite(interval) ? ' · '+(interval % 60 === 0 ? interval/60+' min' : interval+' sec')+' intervals' : '';
    $('energyTrendSubtitle').textContent = (trend && !trend.grouped ? 'All recorded intervals' : 'Recorded intervals'+duration)+' · UTC+08 · Gaps show where readings are missing'+
      (pesos && rate !== null ? ' · ₱'+num(rate,2)+'/kWh' : '');
    const empty = $('energyTrendEmpty');
    empty.style.display = show ? 'none' : 'flex';
    empty.querySelector('strong').textContent = pesos && rate === null ? 'Set electricity rate' : 'No estimate for this selection';
    empty.querySelector('span').textContent = pesos && rate === null ? 'Use Tariff to enter the price per kWh.' : missing;
    const canvas = $('energyTrendChart');
    canvas.style.visibility = show ? 'visible' : 'hidden';
    canvas.setAttribute('aria-hidden', String(!show));
    const time = new Intl.DateTimeFormat('en-SG', {timeZone:'Asia/Singapore',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
    const intervalLabel = point => time.format(Date.parse(point.observed_at)) + (point.ended_at ? ' – '+time.format(Date.parse(point.ended_at)) : '');
    const controllerLabel = point => point.controller_name || (point.node_id ? 'Controller name unavailable' : 'All selected controllers');
    window.EcoTrackEnergyComparison.showChartSummary($('energyTrendSummary'), points, usable ? energy.energy_kwh : null,
      $('historyChartUnit').value, rate, time, (energy?.devices?.length || 0) > 1);
    function values(point) {
      const kwh = point.energy_kwh;
      return [Number.isFinite(kwh) ? num(kwh,detail ? 6 : 3)+' kWh' : 'No reading',
        Number.isFinite(kwh) && rate !== null ? '₱'+num(kwh*rate,detail ? 4 : 2) : '—',
        Number.isFinite(point.estimated_seconds) ? num(point.estimated_seconds/3600,3) : '—'];
    }
    if ($('intervalDetails').open) {
      const rows = usable ? (detail?.items || points) : [];
      $('intervalValueRows').innerHTML = rows.map(point => (point.gap_before ? '<tr><td colspan="5">Gap in recorded coverage</td></tr>' : '') +
        '<tr><th scope="row">'+esc(intervalLabel(point))+'</th><td>'+esc(controllerLabel(point))+'</td>'+
        values(point).map(value => '<td>'+value+'</td>').join('')+'</tr>').join('') ||
        '<tr><td colspan="5">No eligible readings</td></tr>';
    }
    if (typeof Chart !== 'function') return;
    const color = document.documentElement.classList.contains('dark') ? '#94a3b8' : '#475569';
    const amount = point => Number.isFinite(point.energy_kwh) && (!pesos || rate !== null)
      ? point.energy_kwh * (pesos ? rate : 1) : null;
    const byController = new Map();
    for (const point of points) {
      const x = Date.parse(point.observed_at);
      if (!Number.isFinite(x)) continue;
      const key = JSON.stringify([point.node_id, point.aircon_id]);
      if (!byController.has(key)) byController.set(key,{label:[controllerLabel(point),point.aircon_name].filter(Boolean).join(' · '), data:[]});
      const series = byController.get(key);
      if (series.data.length && (series.end < x || point.gap_before)) {
        series.data.push({x:(series.data[series.data.length-1].x+x)/2,y:null});
      }
      series.data.push({x,y:amount(point)});
      series.end = Date.parse(point.ended_at);
    }
    const multiple = byController.size > 1;
    const palette = [pesos?'#0891b2':'#10b981','#3b82f6','#a78bfa','#f59e0b','#ec4899'];
    const series = [...byController.values()];
    if (!series.length) series.push({label:unit,data:[]});
    const labels = [...new Set(series.flatMap(line => line.data.map(point => point.x)))].sort((a,b)=>a-b);
    const data = {labels, datasets:series.map((line,index) => {
      const stroke = palette[index % palette.length];
      return {label:multiple ? line.label : unit, data:multiple ? line.data : line.data.map(p=>p.y), ...(multiple ? {parsing:false} : {}),
        borderColor:stroke, backgroundColor:stroke+'20', pointBackgroundColor:stroke,
        borderWidth:2.5, pointRadius:line.data.length > 80 ? 1.5 : 2.5,
        cubicInterpolationMode:'monotone', tension:.35, fill:!multiple, spanGaps:false};
    })};
    const options = {responsive:true, maintainAspectRatio:false, animation:false, events:[],
      plugins:{legend:{display:multiple}, tooltip:{enabled:false}},
      scales:{x:{type:'linear',min:labels[0],max:labels.length===1 ? labels[0]+1000 : labels.at(-1),
        ticks:{color,maxTicksLimit:6,maxRotation:0,callback:value=>time.format(value)},grid:{display:false}},
        y:{beginAtZero:true,ticks:{color},title:{display:true,text:unit,color}}}};
    const chart = charts.get('energyTrendChart');
    if (chart) { chart.data=data; chart.options=options; chart.update('none'); }
    else charts.set('energyTrendChart', new Chart(canvas,{type:'line',data,options}));
  }
  function openReferenceDialog(templateId, titleId) {
    consumersView?.dispose();
    $('sensorDialog')?.remove(); const prior=document.activeElement;
    const dialog=document.createElement('dialog');dialog.id='sensorDialog';dialog.className='sensor-reference-dialog';dialog.setAttribute('aria-labelledby',titleId);
    dialog.append($(templateId).content.cloneNode(true));$('sensorDialogs').append(dialog);
    const close=()=>{dialog.close();dialog.remove();prior?.focus?.();};
    dialog.querySelectorAll('[data-close-reference]').forEach(button=>button.addEventListener('click',close));
    dialog.addEventListener('cancel',event=>{event.preventDefault();close();});dialog.showModal();return {dialog,close};
  }
  function openTariff() {
    const {close}=openReferenceDialog('sensorTariffTemplate','tariffModalTitle');
    $('tariffRateInput').value=tariff() ?? ''; $('utilityProviderInput').value=(window.EcoTrackAccountStorage || localStorage).getItem('ecoTrack_utility_provider') || '';
    const preview=()=>{const rate=Number($('tariffRateInput').value);$('tariffPreviewBill').textContent=energy?.available && $('tariffRateInput').value!=='' && Number.isFinite(rate) && rate>=0 ? '₱'+num(energy.energy_kwh*rate,2)+' · experimental' : 'Unavailable';};
    preview();$('tariffRateInput').addEventListener('input',preview);
    $('resetTariffDefaultBtn').addEventListener('click',()=>{ for(const key of ['ecoTrack_tariff_rate','ecoTrack_target_budget','ecoTrack_utility_provider'])(window.EcoTrackAccountStorage || localStorage).removeItem(key);close();renderEnergy(); });
    $('tariffConfigForm').addEventListener('submit',event=>{
      event.preventDefault();if(!$('tariffConfigForm').reportValidity())return;
      (window.EcoTrackAccountStorage || localStorage).setItem('ecoTrack_tariff_rate',Number($('tariffRateInput').value).toFixed(2));
      const provider=$('utilityProviderInput').value.trim();if(provider)(window.EcoTrackAccountStorage || localStorage).setItem('ecoTrack_utility_provider',provider);else (window.EcoTrackAccountStorage || localStorage).removeItem('ecoTrack_utility_provider');
      close();renderEnergy();
    });
  }
  const logHeadings = ['Timestamp (UTC+08:00)', 'AC Controller Name', 'Building', 'Floor', 'Room', 'Attached Aircon Type', 'AC State', 'Temperature Setpoint (°C)', 'Blower Fan Speed', 'RSSI (dBm)', 'Recorded Status'];
  function logValues(row, controlOutput = false) {
    const node = [...nodes,...registryDevices].find(item =>
      [item.id,item.cloud_node_id,item.monitoring_id].filter(Boolean).includes(row.node_id) ||
      row.cloud_node_id && [item.id,item.cloud_node_id].includes(row.cloud_node_id));
    const sameAssignment = row.aircon_id && row.aircon_id === node?.aircon_id;
    const room = row.room_id && locationRegistry.rooms.find(item => item.id === row.room_id);
    const floor = room && locationRegistry.floors.find(item => item.id === room.floor_id);
    const building = room && locationRegistry.buildings.find(item => item.id === (floor?.building_id || room.building_id));
    const location = room ? [building?.name, floor?.name, room.name] : (row.location || (sameAssignment ? node.location : '') || '').split('·').map(value => value.trim());
    const settings = window.EcoTrackAirconState?.displaySettings(row.control_snapshot, row.observed_at || '');
    const fan = settings && settings.fanLabel !== '—' ? settings.fanLabel + (settings.state?.turbo === true ? ' · TURBO' : '') : '—';
    const mode = String(settings?.state?.mode || '').trim().toLowerCase();
    const acState = controlOutput ? (mode === 'fan_only' ? 'FAN' : mode === 'off' ? 'OFF' : settings?.modeLabel ?? '—')
      : row.ac_on != null ? (row.ac_on ? 'Confirmed ON' : 'Confirmed OFF')
        : settings?.power === true ? 'ON setting' : settings?.power === false ? 'OFF setting' : 'Unknown';
    const setpoint = Number.isFinite(row.target_temperature_c) ? row.target_temperature_c : (settings?.temperature ?? '—');
    const name = row.sensor_name && row.sensor_name !== row.device_id ? row.sensor_name : node?.name || row.sensor_name;
    return [stamp(row.observed_at), name ? deviceLabel(name) : '—', location[0] || '—', location[1] || '—', location[2] || '—', row.aircon_type || (sameAssignment ? node.aircon_type : null) || '—', acState, setpoint, fan, row.rssi_dbm ?? '—', row.connection_status || '—'].map(value => value === 'Unavailable' ? '—' : value);
  }
  function chart(id, field, color, unit, params, received) {
    const points = stats?.points || [], isHistory = field === 'power_setting';
    const values = isHistory ? [] : [...points.map(point => point[field]), ...received.temp.map(point => point.value)].filter(Number.isFinite);
    const modes = [
      { mode: 'cool', label: 'Cold', y: 4, color: '#06b6d4' },
      { mode: 'dry', label: 'Dry', y: 5, color: '#eab308' },
      { mode: 'auto', label: 'Auto', y: 6, color: '#14b8a6' },
      { mode: 'fan_only', label: 'Fan Only', y: 3, color: '#818cf8' },
      { mode: 'off', label: 'Off (mode)', y: 2, color: '#64748b' },
      { mode: 'heat', label: 'Heat', y: 7, color: '#f97316' }
    ];
    const markers = (label, color, data) => ({label, data, backgroundColor: color, showLine: false, pointRadius: 4, clip: 4});
    const datasets = isHistory ? [
      ...modes.map(({mode, label, y, color}) => markers(label, color, points.map(point =>
        (point.mode_settings ?? [point.operating_mode]).some(value => (value === 'fan' ? 'fan_only' : value) === mode) ? y : null))),
      markers('ON', '#10b981', points.map(point => point.power_setting_on === 1 ? 1 : null)),
      markers('OFF', '#94a3b8', points.map(point => point.power_setting_off === 1 ? 0 : null))
    ] : [{ label: unit, data: points.map(point => point[field]), borderColor: color, borderWidth: 2, pointRadius: 2, spanGaps: false, tension: .1 }];
    for (const dataset of datasets) {
      dataset.data = dataset.data.map((y, index) => ({x: Date.parse(points[index].observed_at), y}));
    }
    const irPoints = isHistory ? [
      ...received.mode.map(point => ({...point, y: modes.find(mode => mode.mode === (point.value === 'fan' ? 'fan_only' : point.value))?.y})),
      ...received.power.map(point => ({...point, y: point.value ? 1 : 0}))
    ] : received.temp.map(point => ({...point, y: point.value}));
    const ir = irPoints.filter(point => Number.isFinite(point.y)).sort((a, b) => a.x - b.x);
    if (ir.length) datasets.push({...markers('Received IR', '#f59e0b', ir), pointStyle: 'triangle', pointRadius: 5});
    const hasReadings = datasets.some(dataset => dataset.data.some(point => Number.isFinite(point.y)));
    $(id + 'Empty').hidden = hasReadings;
    $(id + 'Empty').textContent = isHistory ? 'No recorded modes or ON/OFF settings in this window.' : 'No recorded target setpoints in this window.';
    if (typeof Chart !== 'function') return;
    const dark = document.documentElement.classList.contains('dark'), text = dark ? '#94a3b8' : '#64748b';
    const axisLabel = new Intl.DateTimeFormat('en-SG', {timeZone:'Asia/Singapore', month:'short', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:true});
    const stateLabels = {0:'OFF', 1:'ON', ...Object.fromEntries(modes.map(({y,label}) => [y,label]))};
    const options = { responsive: true, maintainAspectRatio: false, animation: false,
      plugins: { legend: { display: isHistory || ir.length > 0, labels: { color: text, boxWidth: 10 } }, tooltip: { callbacks: {
        title: items => items.length ? axisLabel.format(items[0].parsed.x) : '',
        label: ({parsed, raw}) => {
          const value = isHistory ? stateLabels[parsed.y] : num(parsed.y, 0) + ' ' + unit;
          return raw.device ? 'Received IR · ' + raw.device + ' · ' + value : value;
        }
      } } }, scales: {
        x: { type:'linear', min:Date.parse(params.get('from')), max:Date.parse(params.get('to')),
          grid: { display:false }, ticks: { color:text, maxTicksLimit:6, maxRotation:0, callback:value => axisLabel.format(value) } },
        y: { grid: { color:dark ? '#ffffff0c' : '#0f172a0c' }, ticks: { color:text }, title: { display:!!unit, text:unit, color:text } }
      }
    };
    if (isHistory) {
      Object.assign(options.scales.y, { min: 0, max: 7, ticks: { color: text, stepSize: 1, callback: value => stateLabels[value] || '' } });
    }
    if (field === 'target_temperature_c') {
      // Chart.js defaults to 0–1 without readings. Use °C bounds, with real data
      // allowed to include negative values and temperatures outside a typical room range.
      const minimum = values.length ? Math.min(...values) : 0, maximum = values.length ? Math.max(...values) : 40;
      const padding = values.length ? Math.max(2, (maximum - minimum) * .1) : 0;
      Object.assign(options.scales.y, { min: Math.floor((minimum - padding) / 5) * 5, max: Math.ceil((maximum + padding) / 5) * 5, ticks: { color: text, precision: 0 } });
    }
    const data = {datasets};
    let instance = charts.get(id);
    if (!instance) { instance = new Chart($(id), { type: 'line', data, options }); charts.set(id, instance); }
    else { instance.data = data; instance.options = options; instance.update('none'); }
  }
  let renderedLogRows = '';
  function renderHistory() {
    const rows = history.length ? history.map(row => '<tr>' + logValues(row, true).map((value, column) => `<td${column >= 9 && Number.isFinite(Date.parse(row.connection_observed_at || '')) ? ' title="' + esc('Connection recorded ' + stamp(row.connection_observed_at)) + '"' : ''}>${esc(column === 7 && Number.isFinite(value) ? num(value, 0) : value)}</td>`).join('') + '</tr>').join('') : `<tr><td colspan="${logHeadings.length}" class="sensor-log-empty"><div class="sensor-log-empty-content" role="status"><div class="sensor-log-empty-icon" aria-hidden="true"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 12h5l3-9 4 18 3-9h5"/></svg></div><strong>${available ? 'No AC Controller Readings for This Interval' : 'AC Controller Readings Unavailable'}</strong><p>${available ? 'No Aircon Control settings match these filters.' : 'Refresh after the local backend reconnects.'}</p></div></td></tr>`;
    const table = $('sensorLogTable');
    if (renderedLogRows !== rows) {
      renderedLogRows = rows;
      const frame = table.firstElementChild;
      const hadFrameFocus = frame && document.activeElement === frame;
      table.innerHTML = '<div class="sensor-table-wrap eco-table-frame" tabindex="0" role="region" aria-label="AC controller data logs, scroll to view all columns"><table class="sensor-table eco-data-table"><caption class="sr-only">Recorded Aircon Control settings in the selected observation period</caption><thead><tr>' + logHeadings.map(label => `<th scope="col">${esc(label)}</th>`).join('') + '</tr></thead><tbody>' + rows + '</tbody></table></div>';
      if (hadFrameFocus) table.firstElementChild.focus({preventScroll:true});
      if (frame) { table.firstElementChild.scrollLeft = frame.scrollLeft; table.firstElementChild.scrollTop = frame.scrollTop; }
    }
    $('sensorPageInfo').textContent = total ? `${(pageNumber - 1) * 50 + 1}–${Math.min(pageNumber * 50, total)} of ${total}` : available ? 'No readings' : '';
    $('sensorPrevious').disabled = pageNumber <= 1; $('sensorNext').disabled = pageNumber * 50 >= total;
    document.querySelectorAll('[data-export]').forEach(button => { button.disabled = exporting; });
  }
  function render() {
    populate();
    if (page === 'logs') renderEnergy();
    if (page === 'analytics') renderAnalytics();
    else if (page === 'logs') renderHistory();
    else { renderLocations(); renderFleet(); }
  }
  function showSensorLoading() {
    if (!window.EcoTrackSkeletons) return;
    $('sensorLoading')?.remove();
    const loading = document.createElement('div'); loading.id = 'sensorLoading'; loading.setAttribute('role', 'status'); loading.setAttribute('aria-label', 'Loading AC controller data');
    if (page === 'telemetry') {
      const line = width => `<div class="eco-skeleton sensor-skeleton-line" style="width:${width}" aria-hidden="true"></div>`;
      const card = `<article class="sensor-node sensor-telemetry-card" aria-hidden="true"><div class="sensor-node-top"><div>${line('130px')}${line('90px')}</div><div class="sensor-mode-tile">${line('74px')}</div></div><div class="sensor-node-asset">${line('100px')}</div><div class="sensor-node-metrics">${[0,1].map(()=>'<div class="sensor-metric">'+line('22px')+line('76px')+line('90px')+'</div>').join('')}</div><div class="sensor-hardware-metrics">${[0,1].map(()=>'<div>'+line('60px')+line('80px')+'</div>').join('')}</div><div class="sensor-power-row">${line('64px')}${line('80px')}</div><div class="sensor-schedule-preview">${[0,1,2].map(()=>'<div>'+line('46px')+line('54px')+'</div>').join('')}</div><footer>${line('80px')}${line('55px')}</footer></article>`;
      loading.innerHTML = `<div class="sensor-telemetry-layout"><aside class="eco-location-panel sensor-panel sensor-cabinet"><h2 class="eco-location-title">${sensorIcon('location')}Location</h2><div id="sensorLoadingLocations" class="eco-location-tree"></div></aside><section class="sensor-panel sensor-interface"><div class="sensor-panel-head">${line('130px')}${line('70px')}</div><div id="sensorLoadingFleet" class="sensor-interface-grid has-devices" aria-hidden="true">${card}${card}</div></section></div>`;
    } else if (page === 'analytics') {
      loading.innerHTML = '<div id="sensorLoadingMetrics" class="sensor-loading-metrics" aria-hidden="true"></div><div class="sensor-chart-grid" aria-hidden="true"><div id="sensorLoadingChartA"></div><div id="sensorLoadingChartB"></div></div>';
    } else {
      loading.innerHTML = '<div id="sensorLoadingMetrics" class="sensor-loading-metrics" aria-hidden="true"></div><div class="sensor-chart-grid" aria-hidden="true"><div id="sensorLoadingChartA"></div><div id="sensorLoadingChartB"></div></div><div id="sensorLoadingChartC" aria-hidden="true"></div>';
    }
    $('sensorApp').before(loading); $('sensorApp').hidden = true;
    if (page === 'telemetry') { EcoTrackSkeletons.renderRoomListSkeleton('sensorLoadingLocations', { count: 3 }); }
    else { EcoTrackSkeletons.renderKpiStripSkeleton('sensorLoadingMetrics', { count: 3 }); for (const id of ['sensorLoadingChartA', 'sensorLoadingChartB', 'sensorLoadingChartC']) if ($(id)) EcoTrackSkeletons.renderChartSkeleton(id); }
  }
  function hideSensorLoading() { initialLoadSettled = true; $('sensorLoading')?.remove(); $('sensorApp').hidden = false; }
  async function refresh({ poll = false } = {}) {
    saveView();
    if (poll && running) return;
    let key;
    try { key = sessionKey(); } catch (failure) { error(failure.message); return; }
    const cache = window.EcoDataBus, accountScope = cache?._sessionScope();
    if(page==='telemetry' && loaded && !running && $('sensorFleet') && !$('sensorApp').hidden)fleetPosition={location:locationFilter || '',top:$('sensorFleet').scrollTop};
    const id = ++revision; controller?.abort(); controller = new AbortController(); running = true; energyFresh=false;
    $('sensorRefresh').disabled = true; $('sensorRefresh').setAttribute('aria-busy', 'true');
    document.querySelectorAll('[data-sensor-retry]').forEach(button => { button.disabled = true; });
    $('sensorApp').setAttribute('aria-busy', 'true');
    if(page==='logs')window.EcoTrackFutureCost?.notify();
    if (loaded && snapshotKey !== key) { stats = null; energy = null; previousEnergy = null; history = []; total = 0; available = false; render(); }
    if (!loaded && !initialLoadSettled) showSensorLoading();
    let registry = Promise.resolve();
    try {
      // Registry work shares this loading phase; it cannot replace an already rendered
      // empty state later. Keep polling renders until both metadata and readings settle.
      registry = (!poll || Date.now() - locationsChecked >= 60000) ? refreshLocations({renderNow:false}) : Promise.resolve();
      if (!poll || Date.now() - locationsChecked >= 60000) locationsChecked = Date.now();
      const sync = syncCloudRegistry({force:!poll});
      let delta = poll && loaded && Number.isInteger(dataVersion) && dataGeneration;
      let data = await request(delta ? '/changes?since=' + dataVersion + '&generation=' + encodeURIComponent(dataGeneration) : '/devices', {signal:controller.signal});
      await registry;
      const synced = poll && loaded ? registrySyncResult : await sync;
      if (id !== revision || cache && accountScope !== cache._sessionScope()) return;
      if (synced?.success && synced.data?.changed) { data = await request('/devices', {signal:controller.signal}); delta = false; }
      const changed = !delta || data.reset || data.items.length || data.removed?.length;
      if (delta && !data.reset) {
        const replacements = new Map(data.items.map(node => [node.id,node])), removed = new Set(data.removed || []);
        nodes = nodes.filter(node => !removed.has(node.id)).map(node => replacements.get(node.id) || node);
        for (const node of data.items) if (!nodes.some(item => item.id === node.id)) nodes.push(node);
      } else nodes = data.items;
      dataVersion = Number.isInteger(data.version) ? data.version : null; dataGeneration = data.generation || null;
      if (pendingSensorId) {
        const select = $('sensorSelect');
        if (select) select.value = '';
        if (select && filterDevices().some(node => node.id === pendingSensorId)) { const option = document.createElement('option'); option.value = pendingSensorId; option.textContent = 'Selected AC controller'; select.appendChild(option); select.value = pendingSensorId; }
        pendingSensorId = '';
        key = sessionKey();
      }
      if (page === 'logs' || changed && page === 'analytics') {
        const params = query(), signal = controller.signal;
        if (intervalSelection !== params.toString()) {
          intervalPage = 1;
          intervalSelection = params.toString();
        }
        const tasks = [
          page === 'analytics' && changed ? request('/analytics?' + params, {signal}) : stats,
          page === 'logs' ? request('/device-events?' + params + `&page=${pageNumber}&per_page=50`, {signal}) : null,
          page === 'logs' && changed ? request('/energy?' + params + '&interval_page=' + intervalPage, {signal}).catch(() => ({available:false,code:'SENSOR_MODEL_UNAVAILABLE'})) : energy
        ];
        tasks.push(page === 'logs' && changed
          ? request('/energy?' + window.EcoTrackEnergyComparison.previousQuery(params, period), {signal})
            .catch(() => ({available:false, reason:'Previous period estimate unavailable.'}))
          : previousEnergy);
        const [analytics, rows, forecast, priorForecast] = await Promise.all(tasks);
        if (id !== revision || cache && accountScope !== cache._sessionScope()) return;
        stats = analytics || null; energy = forecast || null; previousEnergy = priorForecast || null; history = rows?.items || []; total = rows?.total || 0;
      }
      loaded = true; available = true; lastRefreshAt = new Date().toISOString(); ageCachedNodes();
      energyFresh=page==='logs' && energy?.available===true;
      snapshotKey = key;
      window.EcoDataBus?.mutate(key, {nodes, stats, energy, previousEnergy, history, total, registryDevices, locationRegistry, dataVersion, dataGeneration, lastRefreshAt});
      void refreshHeartbeats();
      if(page==='logs')energySelection=query().toString();
      if(page==='logs')window.EcoTrackFutureCost?.notify();
      if (pageNumber > 1 && !history.length) { pageNumber = 1; running = false; refresh(); return; }
      const syncWarning=synced?.success===false?'Device registry sync unavailable. '+(synced.error || 'Retry the refresh.')+' Local AC controller readings are still shown.':'';
      $('sensorConnection').textContent = (syncWarning ? 'Local backend connected · Registry sync unavailable' : 'Local backend connected') + ' · Last successful refresh: ' + stamp(lastRefreshAt); hideSensorLoading(); error(syncWarning, Boolean(syncWarning)); render();
    } catch (failure) {
      await registry;
      if (id !== revision || cache && accountScope !== cache._sessionScope()) return;
      if (!loaded || snapshotKey !== key) { available = false; stats = null; energy = null; previousEnergy = null; history = []; total = 0; }
      else ageCachedNodes();
      if(page==='telemetry' || page==='logs')void refreshHeartbeats();
      if(page==='logs')window.EcoTrackFutureCost?.notify();
      $('sensorConnection').textContent = loaded && snapshotKey === key ? 'Cached data · refresh unavailable' + (lastRefreshAt ? ' · Last successful refresh: ' + stamp(lastRefreshAt) : '') : 'Local readings unavailable';
      hideSensorLoading(); error(failure.name === 'AbortError' ? 'The local readings service did not respond.' : failure.message, true); render();
    } finally { if (id === revision) { running = false; $('sensorApp').setAttribute('aria-busy', 'false'); $('sensorRefresh').disabled = false; $('sensorRefresh').setAttribute('aria-busy', 'false'); document.querySelectorAll('[data-sensor-retry]').forEach(button => { button.disabled = false; }); } }
  }
  function openDialog(title, content) {
    liveDetailId = null;
    consumersView?.dispose();
    $('sensorDialog')?.remove(); const prior = document.activeElement;
    $('sensorDialogs').innerHTML = `<dialog class="sensor-dialog" id="sensorDialog" aria-labelledby="sensorDialogTitle"><form id="sensorForm"><h2 id="sensorDialogTitle">${esc(title)}</h2>${content}<p class="sensor-form-error" id="sensorFormError" role="alert"></p><div class="sensor-dialog-footer"><button type="button" class="sensor-button" id="sensorDialogClose">Close</button></div></form></dialog>`;
    const dialog = $('sensorDialog');
    const close = () => { liveDetailId = null; dialog.close(); dialog.remove(); prior?.focus?.(); };
    $('sensorDialogClose').addEventListener('click', close);
    dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
    dialog.showModal();
  }
  function download(blob, name) { const url = URL.createObjectURL(blob), link = document.createElement('a'); link.href = url; link.download = name; document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
  function openTopConsumers() {
    if (consumersView?.dialog.open) return;
    const names={locations:'Location / AC controller',airconTypes:'Aircon equipment type'};
    const {dialog}=openReferenceDialog('sensorConsumersTemplate','topConsumersModalTitle');dialog.classList.add('sensor-reference-consumers');
    const content=dialog.querySelector('#sensorConsumerContent'),status=dialog.querySelector('#sensorConsumerState');
    let abort=null,loadRevision=0,disposed=false,category='locations',totalEnergy=null,rate=null;
    const locationTree = new Map(), branches = new Map(), expanded = new Set();
    const byEnergy = (a,b) => b.energy - a.energy || a.name.localeCompare(b.name);
    let rankings={buildings:[],floors:[],rooms:[],sensors:[],airconTypes:[]};
    const dispose=()=>{disposed=true;++loadRevision;abort?.abort();if(consumersView?.dialog===dialog)consumersView=null;};
    consumersView={dialog,dispose};dialog.addEventListener('close',dispose,{once:true});
    const active=()=>!disposed&&dialog.open&&dialog.isConnected;
    const showState=(phase,title,message,action='')=>{
      content.hidden=true;status.hidden=false;status.dataset.phase=phase;status.setAttribute('role',phase==='error'?'alert':'status');
      dialog.setAttribute('aria-busy',String(phase==='loading'));
      status.innerHTML=(phase==='loading'?'<span class="sensor-consumer-spinner" aria-hidden="true"></span>':'')+'<h3>'+esc(title)+'</h3><p>'+esc(message)+'</p>'+(action?'<p class="sensor-consumer-action">'+esc(action)+'</p>':'')+(phase!=='loading'?'<button type="button" class="sensor-button primary" data-consumer-retry>Retry</button>':'');
      status.querySelector('[data-consumer-retry]')?.addEventListener('click',()=>void load({force:true}));
      $('modalScopeTotalKwh').textContent=phase==='loading'?'Loading…':'—';$('modalScopeTotalCost').textContent='—';
    };
    function scope(params){
      const date=value=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Singapore',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(value));
      const from=date(params.get('from')),through=date(Date.parse(params.get('to'))-1);
      $('modalScopePeriod').textContent=period+' · '+(from===through?from:from+' to '+through)+' · '+($('sensorSelect').selectedOptions[0]?.textContent || 'All AC Controllers')+' · '+(params.get('start_time') || '00:00')+'–'+(params.get('end_time') || '24:00')+' (UTC+08:00)';
      rate=tariff();$('modalScopeTariff').textContent=rate===null?'Not configured':'₱'+num(rate,2)+' / kWh';
    }
    function renderRankings(result){
      totalEnergy=result.energy_kwh;
      const devices=(Array.isArray(result.devices)?result.devices:[]).filter(device=>device&&device.node_id&&Number.isFinite(device.energy_kwh)&&device.energy_kwh>=0);
      if(!devices.length){showState('empty','No eligible energy rankings',result.reason || 'No device has covered energy readings in this selection.','Choose a period with continuous eligible AC controller readings, then retry.');return;}
      locationTree.clear();
      branches.clear();
      expanded.clear();
      const groups = {buildings:new Map(), floors:new Map(), rooms:new Map(), sensors:new Map(), airconTypes:new Map()};
      let branchId = 0;
      function add(map, key, name, energy) {
        if (!map.has(key)) map.set(key, {name, energy:0, children:new Map(), id:++branchId});
        const item = map.get(key);
        item.energy += energy;
        return item;
      }
      for (const device of devices) {
        const registered = registryDevices.find(node => device.aircon_id && node.aircon_id === device.aircon_id &&
          [node.cloud_node_id, node.monitoring_id].includes(device.node_id));
        const location = device.location || registered?.location || '';
        const legacy = /^(.+?)\s*\(([^()]+)[·•]([^()]+)\)$/.exec(location);
        const parts = (legacy ? [legacy[2], legacy[3], legacy[1]] : location.split(/[·•]/)).map(part => part.trim());
        const known = parts.length === 3 && parts.every(Boolean);
        const deviceName = deviceLabel(device.sensor_name || registered?.name || 'AC controller name unavailable');
        const type = device.aircon_type?.trim() || registered?.aircon_type?.trim() || 'Aircon type unavailable';
        const kwh = device.energy_kwh;
        let branch = locationTree;
        if (known) {
          ['buildings','floors','rooms'].forEach((level, depth) => {
            const path = parts.slice(0, depth + 1);
            const categoryItem = add(groups[level], JSON.stringify(path), parts[depth], kwh);
            categoryItem.context = path.slice(0, -1).join(' / ');
            const item = add(branch, parts[depth], parts[depth], kwh);
            item.kind = ['Building','Floor','Room'][depth];
            (item.types ??= new Set()).add(type);
            branch = item.children;
          });
        } else {
          const unknown = add(branch, null, 'Location unavailable', kwh);
          (unknown.types ??= new Set()).add(type);
          for (const level of ['buildings','floors','rooms']) add(groups[level], null, unknown.name, kwh);
          branch = unknown.children;
        }
        const deviceRow = add(branch, JSON.stringify([device.node_id,device.aircon_id]), deviceName, kwh);
        deviceRow.kind = 'AC controller';
        deviceRow.aircon = device.aircon_name || registered?.aircon_name;
        (deviceRow.types ??= new Set()).add(type);
        const controller = add(groups.sensors, device.node_id, deviceName, kwh);
        const controllerLocation = known ? parts.join(' / ') : 'Location unavailable';
        (controller.assignments ??= new Set()).add(controllerLocation+' · '+type);
        add(groups.airconTypes, type, type, kwh);
      }
      for (const [level, groupsAtLevel] of Object.entries(groups)) rankings[level] = [...groupsAtLevel.values()].sort(byEnergy);
      status.hidden=true;content.hidden=false;dialog.setAttribute('aria-busy','false');
      $('modalScopeTotalKwh').textContent=num(totalEnergy,3)+' kWh · experimental';$('modalScopeTotalCost').textContent=rate===null?'Tariff unavailable':'₱'+num(totalEnergy*rate,2);
      const categories = {buildings:'Building', floors:'Floor', rooms:'Room', sensors:'AC controller', airconTypes:'Aircon type'};
      $('consumerLeadersBody').innerHTML = Object.entries(categories).map(([key, label]) => {
        const items = rankings[key], [top] = items;
        const details = top.assignments ? [...top.assignments].sort() : [top.context].filter(Boolean);
        const tied = items.filter(item => item.energy === top.energy).length - 1;
        if (tied) details.push('Tied with '+tied+' other'+(tied === 1 ? '' : 's'));
        const cost = rate === null ? 'Tariff unavailable' : '₱'+num(top.energy * rate, 2);
        const share = totalEnergy > 0 ? num(top.energy / totalEnergy * 100, 1)+'%' : '—';
        const consumer = top.energy > 0
          ? '<strong>'+esc(top.name)+'</strong>'+details.map(detail => '<small>'+esc(detail)+'</small>').join('')
          : 'No estimated use';
        return `<tr><th scope="row">${label}</th>
          <td>${consumer}</td>
          <td data-label="Est. energy">${num(top.energy, 3)} kWh</td>
          <td data-label="Est. cost">${cost}</td><td data-label="Share of total">${share}</td></tr>`;
      }).join('');
      $('sensorConsumerNote').textContent=result.reason || 'Estimates use eligible recorded AC intervals; physical accuracy is unverified.';
      activate(buttons.find(button=>button.dataset.category===category)||buttons[0]);
    }
    async function load({force=false}={}){
      abort?.abort();abort=new AbortController();const signal=abort.signal,id=++loadRevision;
      showState('loading','Loading energy rankings…','Please wait while energy estimates for the selected devices and period are checked.');
      try{
        const params=query(),selection=params.toString();scope(params);
        const cached=!force&&!running&&available&&energySelection===selection&&energy&&typeof energy.reason==='string';
        const result=cached?energy:await request('/energy?'+params,{signal});
        if(!active()||id!==loadRevision)return;
        if(query().toString()!==selection){void load({force:true});return;}
        if(!result?.available||!Number.isFinite(result.energy_kwh)||result.energy_kwh<0){
          const action=({SENSOR_REFERENCE_DISABLED:'Ask your administrator about enabling experimental AC controller estimates, then retry.',SENSOR_MODEL_UNAVAILABLE:'Restart the local backend, then retry.',SENSOR_WINDOW_TOO_LARGE:'Choose a shorter date range, then reopen Top Consumers.',SENSOR_REFERENCE_NO_COVERAGE:'Choose a period with continuous eligible AC controller readings, then retry.',SENSOR_REFERENCE_HISTORY_UNAVAILABLE:'Choose a period with at least one minute of recorded settings, then retry.',CONTROL_HISTORY_UNAVAILABLE:'Choose a period with one minute of continuous eligible recorded AC readings, then retry.',ENERGY_MODEL_UNAVAILABLE:'Restart the local backend to load the controls model, then retry.'})[result?.code] || 'Check the selected devices and date range, then retry.';
          showState('empty','Energy rankings are not ready',result?.reason || 'No valid energy estimates are available for this selection.',action);return;
        }
        renderRankings(result);
      }catch(failure){
        if(!active()||id!==loadRevision||signal.aborted)return;
        showState('error','Could not load energy rankings',failure.name==='AbortError'?'The local backend took too long to respond.':failure.message,'Check the local backend connection, then retry.');
      }
    }
    const buttons=[...dialog.querySelectorAll('[data-category]')],panel=$('topConsumersTableBody').closest('.eco-table-frame');
    const tableBody = $('topConsumersTableBody');
    function renderRows(items, depth = 0) {
      return items.map((item, index) => {
        const expandable = item.children.size > 0;
        if (expandable) branches.set(item.id, item);
        const open = expanded.has(item.id);
        const types = item.types ? [...item.types].sort().join(', ') : '';
        const caption = [item.kind, item.aircon, types].filter(Boolean).join(' · ');
        const label = `<span class="consumer-row-name">${esc(item.name)}${caption ? '<small>'+esc(caption)+'</small>' : ''}</span>`;
        const name = expandable
          ? `<button type="button" class="consumer-branch" data-branch="${item.id}" aria-expanded="${open}"><span aria-hidden="true" class="consumer-chevron"></span>${label}</button>`
          : label;
        const row = `<tr data-depth="${depth}"><td>${index+1}</td><td><div class="consumer-level" style="--depth:${depth}">${name}</div></td><td>${totalEnergy>0?num(item.energy/totalEnergy*100,1)+'%':'—'}</td><td>${num(item.energy,3)}</td><td>${rate===null?'Tariff unavailable':'₱'+num(item.energy*rate,2)}</td><td>Experimental</td></tr>`;
        return row + (expandable && open ? renderRows([...item.children.values()].sort(byEnergy), depth+1) : '');
      }).join('');
    }
    function drawTable() {
      const items = category === 'locations' ? [...locationTree.values()].sort(byEnergy) : rankings.airconTypes;
      tableBody.innerHTML = renderRows(items);
    }
    tableBody.addEventListener('click', event => {
      const button = event.target.closest('button[data-branch]');
      if (!button) return;
      const id = Number(button.dataset.branch);
      const row = button.closest('tr');
      const depth = Number(row.dataset.depth);
      const open = !expanded.has(id);
      button.setAttribute('aria-expanded', String(open));
      if (open) {
        expanded.add(id);
        const children = [...branches.get(id).children.values()].sort(byEnergy);
        row.insertAdjacentHTML('afterend', renderRows(children, depth + 1));
        // Reveal the first child at the bottom edge without losing the parent.
        const body = dialog.querySelector('.sensor-consumer-body');
        const viewport = body.getBoundingClientRect();
        const child = row.nextElementSibling.getBoundingClientRect();
        body.scrollTop += Math.max(0, Math.min(child.bottom - viewport.bottom, row.getBoundingClientRect().top - viewport.top));
      } else {
        expanded.delete(id);
        while (row.nextElementSibling && Number(row.nextElementSibling.dataset.depth) > depth) {
          row.nextElementSibling.remove();
        }
      }
    });
    panel.id='sensorConsumerPanel';panel.setAttribute('role','tabpanel');panel.tabIndex=0;$('consumersTabContainer').setAttribute('role','tablist');$('consumersTabContainer').setAttribute('aria-label','Consumer categories');
    const activate=button=>{category=button.dataset.category;buttons.forEach(item=>{const active=item===button;item.classList.toggle('active',active);item.setAttribute('aria-selected',String(active));item.tabIndex=active?0:-1;});$('leaderboardNameHeader').textContent=names[category];panel.setAttribute('aria-labelledby',button.id);
      drawTable();};
    buttons.forEach((button,index)=>{
      button.id='sensorConsumerTab-'+button.dataset.category;button.setAttribute('role','tab');button.setAttribute('aria-controls',panel.id);
      button.addEventListener('click',()=>activate(button));button.addEventListener('keydown',event=>{const offset=event.key==='ArrowRight'?1:event.key==='ArrowLeft'?-1:null;const next=event.key==='Home'?buttons[0]:event.key==='End'?buttons.at(-1):offset===null?null:buttons[(index+offset+buttons.length)%buttons.length];if(next){event.preventDefault();activate(next);next.focus();}});
    });activate(buttons[0]);void load();
  }
  function showExportProgress(format, abort) {
    const prior=document.activeElement, dialog=document.createElement('dialog');
    dialog.id='downloadModal';dialog.className='sensor-download-dialog';dialog.setAttribute('aria-labelledby','downloadModalTitle');dialog.setAttribute('aria-describedby','downloadModalSubtitle');
    dialog.innerHTML='<div class="sensor-download-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" stroke-width="2"><polyline points="8 17 12 21 16 17"/><path d="M12 12v9M20.88 18.09A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.29"/></svg></div><h3 id="downloadModalTitle"></h3><p id="downloadModalSubtitle" aria-live="polite">Preparing download…</p><div class="sensor-download-divider"></div><div class="sensor-download-label"><span>Progress</span><strong id="downloadProgressPercent">0%</strong></div><div class="sensor-download-track" role="progressbar" aria-label="Export preparation" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div id="downloadProgressBar" style="width:0%"></div></div><button type="button" id="cancelDownloadBtn">Cancel</button>';
    dialog.querySelector('h3').textContent=format==='pdf'?'Generating PDF':'Generating Excel';
    const cancel=()=>abort.abort();dialog.querySelector('button').addEventListener('click',cancel);dialog.addEventListener('cancel',event=>{event.preventDefault();cancel();});
    document.body.append(dialog);dialog.showModal();let last=0;
    return {
      update(value,text){last=Math.max(last,Math.min(100,value));dialog.querySelector('#downloadProgressBar').style.width=last+'%';dialog.querySelector('#downloadProgressPercent').textContent=last+'%';dialog.querySelector('[role="progressbar"]').setAttribute('aria-valuenow',last);dialog.querySelector('#downloadModalSubtitle').textContent=text;},
      close(){dialog.close();dialog.remove();prior?.focus?.();}
    };
  }
  async function readExportRows(path, params, signal, onProgress) {
    const rows = [], seen = new Set(); let total = null, snapshot = null;
    for (let page = 1; ; page++) {
      if (signal.aborted) throw new DOMException('Export cancelled.', 'AbortError');
      const batch = await request(path + '?' + params + `&page=${page}&per_page=200`, {signal});
      if (!Array.isArray(batch.items) || !Number.isSafeInteger(batch.total) || batch.total < 0) throw new Error('Invalid AC controller history response. Refresh and retry the export.');
      if (total !== null && total !== batch.total) throw new Error('AC controller history changed during export. Refresh and retry.');
      total = batch.total;
      if (page === 1 && batch.snapshot != null) { snapshot = String(batch.snapshot); params.set('snapshot', snapshot); }
      else if (snapshot !== null && String(batch.snapshot) !== snapshot) throw new Error('AC controller history snapshot changed. Refresh and retry the export.');
      for (const row of batch.items) {
        if (typeof row.id !== 'string' || !row.id || seen.has(row.id)) throw new Error('AC controller history contains missing or duplicate records. Refresh and retry the export.');
        seen.add(row.id); rows.push(row);
      }
      if (rows.length > total || !batch.items.length && rows.length < total) throw new Error('AC controller history is incomplete. Refresh and retry the export.');
      onProgress(total ? 10 + Math.round(40 * rows.length / total) : 50);
      if (rows.length === total) return rows;
    }
  }
  async function exportLogs(format) {
    if (exporting || !['pdf', 'xlsx'].includes(format)) return;
    exporting = true; let exportedCount = 0;
    const abort=new AbortController();exportController=abort;
    const buttons = [...document.querySelectorAll('[data-export]')]; buttons.forEach(button => { button.disabled = true; });
    const progress=showExportProgress(format,abort), signal=abort.signal;
    const checkCancelled=()=>{if(signal.aborted)throw new DOMException('Export cancelled.','AbortError');};
    const yieldUI=()=>new Promise(resolve=>setTimeout(resolve,32));
    try {
      const params = query(), selection = params.toString();
      const dateLabel = value => new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Singapore',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(value));
      const reportDate = period === 'daily' ? observationDate : dateLabel(params.get('from')) + ' to ' + dateLabel(Date.parse(params.get('to'))-1);
      const filename = `EcoTrack_AC_Energy_Report_${reportDate.replace(/ to /g,'_to_')}.${format}`;
      if (document.body.dataset.exportContent === 'blank') {
        const message = format === 'pdf' ? 'Preparing a blank PDF…' : 'Preparing a blank workbook…';
        progress.update(10, message);
        $('sensorExportStatus').textContent = message;
        await yieldUI();
        checkCancelled();
        let blob;
        if (format === 'pdf') {
          if (!window.jspdf?.jsPDF) throw new Error('Local PDF library unavailable.');
          blob = new window.jspdf.jsPDF().output('blob');
        } else {
          if (!window.ExcelJS?.Workbook) throw new Error('Local Excel library unavailable.');
          const workbook = new window.ExcelJS.Workbook();
          workbook.addWorksheet('Sheet1');
          blob = new Blob([await workbook.xlsx.writeBuffer()], {type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
        }
        checkCancelled();
        download(blob, filename);
        $('sensorExportStatus').textContent = format === 'pdf' ? 'Blank PDF prepared.' : 'Blank workbook prepared.';
        return;
      }
      progress.update(5,'Reading selected AC controller logs…');
      $('sensorExportStatus').textContent = 'Preparing recorded AC controller logs…';
      {
        const [rows, eventRows] = await Promise.all([
          readExportRows('/telemetry', params, signal, () => {}),
          readExportRows('/device-events', new URLSearchParams(params), signal, value => progress.update(value, 'Reading selected AC controller logs…'))
        ]);
        const [reportStats,reportEnergy]=await Promise.all([request('/analytics?'+params,{signal}),request('/energy?'+params,{signal}).catch(failure=>{checkCancelled();return {available:false,reason:'The energy estimator was unavailable when this report was generated.'};})]);
        checkCancelled();progress.update(65,'Preparing report summary…');await yieldUI();checkCancelled();
        if (query().toString() !== selection) throw new Error('Selection changed. Export the current selection again.');
        exportedCount = eventRows.length;
        const report={rows,headings:logHeadings,values:rows.map(row => logValues(row)),eventRows,eventValues:eventRows.map(row => logValues(row, true)),stats:reportStats,energy:reportEnergy,generated:new Date(),date:reportDate,period,
          scope:$('sensorSelect').selectedOptions[0]?.textContent || 'All AC Controllers',
          time:[$('sensorTimeStart')?.value || 'Start of day',$('sensorTimeEnd')?.value || 'End of day'].join(' to '),
          rate:tariff(),provider:(window.EcoTrackAccountStorage || localStorage).getItem('ecoTrack_utility_provider')?.trim() || 'Not configured',
          filters:Object.fromEntries(params),devices:selected().map(node=>({id:node.id,device_id:node.device_id||node.aircon_device_id||null,name:node.name,aircon_name:node.aircon_name,aircon_id:node.aircon_id,created_at:node.created_at}))};
        if (!window.EcoTrackSensorReports) throw new Error('The AC controller report library is unavailable. Reload and retry.');
        report.futureCost=await window.EcoTrackFutureCost?.capture({context:controllerFutureCostContext(),signal:abort.signal});
        progress.update(72,'Reading Rules Management results…');
        report.ruleAudit=window.EcoTrackReportRules?await window.EcoTrackReportRules.load(report,{signal}):{available:false,reason:'Reload the page to load Rules Management reporting.',rules:[],events:[],rooms:[],ruleRanking:[]};
        if(query().toString()!==selection)throw new Error('Selection changed. Export the current selection again.');
        let blob;progress.update(80,format==='pdf'?'Creating your monitoring report…':'Building spreadsheet logs…');await yieldUI();checkCancelled();
        if (format === 'pdf') {
          if (!window.jspdf?.jsPDF) throw new Error('Local PDF library unavailable.');
          blob=window.EcoTrackSensorReports.pdf(report).output('blob');
        } else {
          if (!window.ExcelJS?.Workbook) throw new Error('Local Excel library unavailable.');
          const workbook=window.EcoTrackSensorReports.excel(report);
          blob=new Blob([await workbook.xlsx.writeBuffer()],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
        }
        checkCancelled();progress.update(100,'Ready to download');await yieldUI();checkCancelled();
        download(blob, filename);
      }
      $('sensorExportStatus').textContent = exportedCount ? 'Export prepared with recorded Aircon Control settings.' : 'Export prepared. No Aircon Control settings match these filters.';
    } catch (failure) { $('sensorExportStatus').textContent = signal.aborted ? 'Export cancelled.' : failure.message; }
    finally { abort.abort();exportController=null;exporting = false; buttons.forEach(button => { button.disabled = false; });progress.close(); }
  }
  document.addEventListener('DOMContentLoaded', () => {
    build();
    // Analytics can paint cached data before its optional chart renderer arrives.
    document.querySelector('script[data-sensor-charts]')?.addEventListener('load', render, { once: true });
    if(page==='logs')window.EcoTrackFutureCost?.configure({source:'controller',context:controllerFutureCostContext});
    if(page==='logs')window.EcoTrackEnergyBudget?.mount();
    $('sensorFleet')?.addEventListener('scroll',()=>{if(loaded && !running && !$('sensorApp').hidden)fleetPosition={location:locationFilter || '',top:$('sensorFleet').scrollTop};},{passive:true});
    $('sensorTariff')?.addEventListener('click', openTariff);
    $('openTopConsumersModalBtn')?.addEventListener('click', openTopConsumers);
    restoreSnapshot(); render(); refresh();
    $('sensorRefresh').addEventListener('click', () => refresh());
    window.initializeResponsiveSidebar?.();
    let timer;
    const startPolling = () => { clearInterval(timer); timer = setInterval(() => { if (!document.hidden) refresh({ poll: true }); }, page === 'telemetry' ? 2000 : 5000); };
    startPolling();
    window.addEventListener('pagehide', () => { saveView(); revision++; running = false; clearInterval(timer); clearTimeout(errorClearTimer); heartbeatController?.abort(); if (heartbeatChannel) window.supabaseClient?.removeChannel?.(heartbeatChannel); heartbeatChannel = null; heartbeatScope = ''; heartbeatChecked = 0; heartbeatInFlight = false; controller?.abort();exportController?.abort();window.EcoTrackFutureCost?.suspend();consumersView?.dispose(); consumersView = null; charts.forEach(chart => chart.destroy()); charts.clear(); $('sensorDialog')?.remove(); });
    window.addEventListener('pageshow', event => { if (event.persisted) { startPolling(); render(); refresh(); } });
    const resume = () => { if (!document.hidden) { heartbeatChecked = 0; refresh({ poll: true }); } };
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('theme:changed', render);
  });
})();
