(function (root) {
  'use strict';
  const wifiIcon = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M2 8.8a16 16 0 0 1 20 0M5 12.2a11 11 0 0 1 14 0M8.5 15.5a5.5 5.5 0 0 1 7 0"/><circle cx="12" cy="19" r="1"/></svg>';
  let modal, options = {}, target = null, revision = 0, linked = false, saving = false, connecting = false, scanning = false, networks = [];
  const get = id => modal.querySelector('#' + id);
  const hardware = () => root.EcoTrackHardwareCloud;
  const bytes = value => new TextEncoder().encode(value).length;
  const identity = node => [node?.node_id, node?.cloud_state?.device_id].find(id => /^esp32s3-[a-f0-9]{12}$/.test(id || ''));
  const visible = () => modal && !modal.classList.contains('hidden');
  const current = session => visible() && session === revision;
  function connected(info, ssid) {
    const ip = info?.ip_address || '';
    return info?.device_id === target?.deviceId && info.wifi_status === 'connected' &&
      typeof info.wifi_ssid === 'string' && !!info.wifi_ssid.trim() && (!ssid || info.wifi_ssid === ssid) &&
      /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every(part => Number(part) <= 255) && ip !== '0.0.0.0';
  }
  function status(message, state = 'idle') {
    get('deviceWifiStatus').textContent = message;
    get('deviceWifiStatus').dataset.state = state;
  }
  function renderControls() {
    const busy = saving || connecting;
    get('deviceWifiConnect').disabled = busy || !target?.deviceId;
    get('deviceWifiConnect').textContent = connecting ? 'Connecting…' : linked ? 'Check connection' : 'Connect via Bluetooth';
    get('deviceWifiScan').disabled = scanning || saving;
    get('deviceWifiScan').textContent = scanning ? 'Scanning…' : 'Refresh';
    get('deviceWifiSave').disabled = busy || !linked;
    get('deviceWifiSave').textContent = saving ? 'Connecting Wi-Fi…' : 'Save & connect';
    get('deviceWifiSave').setAttribute('aria-busy', String(saving));
    for (const id of ['deviceWifiSsid','deviceWifiPassword','deviceWifiPasswordToggle']) get(id).disabled = busy;
    for (const id of ['deviceWifiClose','deviceWifiCancel']) get(id).disabled = saving;
    modal.querySelectorAll('.device-wifi-network').forEach(button => { button.disabled = busy; });
  }
  function renderConnection(info) {
    const ready = connected(info);
    get('deviceWifiCurrentName').textContent = ready ? info.wifi_ssid : 'Not connected';
    get('deviceWifiCurrentDetail').textContent = ready ? 'Connected · Device IP: ' + info.ip_address : 'The controller has not confirmed a Wi-Fi connection.';
  }
  function renderNetworks() {
    const list = get('deviceWifiNetworks');
    list.replaceChildren();
    if (!networks.length) {
      const empty = document.createElement('p'); empty.className = 'device-wifi-empty';
      empty.textContent = scanning ? 'Looking for nearby 2.4 GHz networks…' : 'No verified 2.4 GHz networks found. Refresh or enter the network name below.';
      list.append(empty); return;
    }
    for (const network of networks) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'device-wifi-network';
      button.innerHTML = wifiIcon;
      button.setAttribute('aria-pressed', String(get('deviceWifiSsid').value === network.ssid));
      button.disabled = saving || connecting;
      const text = document.createElement('span'), name = document.createElement('strong'), detail = document.createElement('small');
      name.textContent = network.ssid;
      detail.textContent = [network.security || 'Security not reported', '2.4 GHz',
        Number.isFinite(network.quality) ? network.quality + '% signal at computer' : 'Signal unavailable'].join(' · ');
      text.append(name, detail); button.append(text);
      button.addEventListener('click', () => {
        get('deviceWifiSsid').value = network.ssid;
        get('deviceWifiPassword').value = '';
        renderNetworks(); get('deviceWifiPassword').focus();
      });
      list.append(button);
    }
  }
  async function scan() {
    if (!visible() || scanning || saving) return;
    const session = revision;
    scanning = true; networks = []; renderNetworks(); renderControls();
    get('deviceWifiScanHelp').textContent = 'Scanning from this computer. Keep it near the controller.';
    let timer, abort;
    try {
      const operation = async () => {
        if (root.electron?.invoke) return root.electron.invoke('scan-wifi');
        abort = new AbortController();
        const backend = root.ECOTRACK_CONFIG?.backendUrl || root.electron?.env?.BACKEND_URL || 'http://localhost:5000';
        const response = await fetch(new URL('/api/wifi/scan', backend), {cache:'no-store', signal:abort.signal});
        if (!response.ok) throw new Error('Wi-Fi scan is unavailable. Enter the network name manually.');
        return response.json();
      };
      const result = await Promise.race([operation(), new Promise((_, reject) => {
        timer = setTimeout(() => { abort?.abort(); reject(new Error('Wi-Fi scan timed out. Refresh or enter the network name manually.')); }, 25000);
      })]);
      if (!current(session)) return;
      if (!result?.success || !Array.isArray(result.networks)) throw new Error('Wi-Fi scan is unavailable. Check the computer’s Wi-Fi adapter or enter the network name manually.');
      const unique = new Map();
      for (const network of result.networks) {
        // A reported channel is required; a name alone cannot prove the band.
        if (typeof network.ssid !== 'string' || !network.ssid.trim() || !Number.isInteger(network.channel) ||
            network.channel < 1 || network.channel > 14 || network.is24Ghz === false) continue;
        const quality = typeof network.quality === 'number' && network.quality >= 0 && network.quality <= 100 ? network.quality : null;
        if (!unique.has(network.ssid) || (quality ?? -1) > (unique.get(network.ssid).quality ?? -1)) unique.set(network.ssid, {...network, quality});
      }
      networks = [...unique.values()].sort((a,b) => (b.quality ?? -1) - (a.quality ?? -1));
      get('deviceWifiScanHelp').textContent = 'Networks seen by this computer. The controller must also be within range. Use a password-protected 2.4 GHz network.';
    } catch (_) {
      if (current(session)) get('deviceWifiScanHelp').textContent = 'Scan unavailable. Check the computer’s Wi-Fi adapter, refresh, or enter the network name manually.';
    } finally {
      clearTimeout(timer);
      if (current(session)) { scanning = false; renderNetworks(); renderControls(); }
    }
  }
  async function connect() {
    if (!visible() || saving || connecting || !target?.deviceId) return;
    const session = revision, deviceId = target.deviceId;
    connecting = true; renderControls(); status('Connecting to the selected controller over Bluetooth…', 'pending');
    try {
      const info = await hardware().connect(deviceId);
      if (!current(session)) return;
      if (info?.device_id !== deviceId) throw new Error('The Bluetooth device does not match the selected controller. Choose the correct device.');
      linked = true; renderConnection(info);
      status('Controller connected over Bluetooth. Choose a network and enter its password.');
    } catch (error) {
      if (current(session)) { linked = false; status(error.message || 'Bluetooth connection failed. Keep the controller powered on and nearby, then retry.', 'error'); }
    } finally { if (current(session)) { connecting = false; renderControls(); } }
  }
  async function save(event) {
    event.preventDefault();
    if (!visible() || saving || connecting || !linked) return;
    const ssid = get('deviceWifiSsid').value, pass = get('deviceWifiPassword').value;
    if (!ssid.trim() || bytes(ssid) > 32) { status('Enter a network name of 1–32 bytes.', 'error'); get('deviceWifiSsid').focus(); return; }
    if (bytes(pass) < 8 || bytes(pass) > 63) { status('Enter a Wi-Fi password of 8–63 bytes.', 'error'); get('deviceWifiPassword').focus(); return; }
    const session = revision, deviceId = target.deviceId;
    saving = true; renderControls(); status('Checking the controller, then applying Wi-Fi settings. Keep it powered on and nearby…', 'pending');
    try {
      const before = await hardware().readInfo();
      if (!current(session)) return;
      if (before?.device_id !== deviceId) throw new Error('Wrong Bluetooth controller. Reconnect the selected device before updating Wi-Fi.');
      const version = /^cloud-ir-device-(\d+)\.(\d+)/.exec(before.firmware_version || '');
      const canReconnect = before.capabilities?.wifi_reconfigure === true || version && (Number(version[1]) > 2 || Number(version[1]) === 2 && Number(version[2]) >= 26);
      if (connected(before, ssid) && !canReconnect) throw new Error('To verify a new password for the current network, upload EcoTrack firmware v2.26 or newer and reconnect Bluetooth.');
      // Wi-Fi-only payload: existing device token, cloud settings and assignments stay intact.
      const info = await hardware().provision({device_id:deviceId, ssid, pass, force_reconnect:true});
      if (!current(session)) return;
      if (!connected(info, ssid)) throw new Error('The controller has not confirmed the selected network and a valid IP address. Reconnect Bluetooth and check its connection.');
      renderConnection(info);
      status('Connected to ' + info.wifi_ssid + '. The controller confirmed its Wi-Fi connection. Cloud status updates after its next heartbeat.', 'success');
      get('deviceWifiCancel').textContent = 'Done';
      // Refresh recorded status without manufacturing online feedback or updating node metadata.
      Promise.resolve().then(() => options.onConnected?.()).catch(() => {});
    } catch (error) {
      if (current(session)) status(error.message || 'Wi-Fi could not be confirmed. Reconnect Bluetooth and retry.', 'error');
    } finally {
      if (current(session)) { saving = false; get('deviceWifiPassword').value = ''; hidePassword(); renderControls(); }
    }
  }
  function hidePassword() {
    get('deviceWifiPassword').type = 'password';
    get('deviceWifiPasswordToggle').textContent = 'Show';
    get('deviceWifiPasswordToggle').setAttribute('aria-label','Show Wi-Fi password');
  }
  function close() {
    if (!visible() || saving) return;
    const deviceId = target?.deviceId;
    revision++; modal.classList.add('hidden'); get('deviceWifiPassword').value = ''; hidePassword();
    target = null; linked = false; connecting = false; scanning = false;
    // The verified heartbeat refresh can replace the original row/button.
    requestAnimationFrame(() => {
      if (!visible()) [...document.querySelectorAll('#nodeTableBody tr[data-id]')]
        .find(row => row.dataset.id === deviceId)?.querySelector('.registry-more')?.focus();
    });
  }
  function open(node) {
    if (!modal) mount();
    if (saving) return;
    revision++; target = {deviceId:identity(node)}; linked = false; connecting = false; scanning = false; networks = [];
    get('deviceWifiName').textContent = root.ecoDeviceDisplayName?.(node.name || node.node_id) || node.name || 'AC controller';
    get('deviceWifiCurrentName').textContent = node.wifi_ssid || 'Not reported';
    get('deviceWifiCurrentDetail').textContent = 'Last reported network · Connect Bluetooth to check the current connection.';
    get('deviceWifiSsid').value = node.wifi_ssid || ''; get('deviceWifiPassword').value = ''; hidePassword();
    get('deviceWifiCancel').textContent = 'Cancel';
    status(target.deviceId ? 'Keep the controller powered on and nearby. Connect Bluetooth to change its Wi-Fi.' : 'This record has no verified controller identity. Complete device registration before changing Wi-Fi.', target.deviceId ? 'idle' : 'error');
    modal.classList.remove('hidden'); renderControls(); renderNetworks(); scan();
  }
  function mount(settings = {}) {
    options = settings;
    if (modal) return;
    modal = document.createElement('div'); modal.id = 'deviceWifiModal'; modal.className = 'device-wifi hidden';
    modal.setAttribute('role','dialog'); modal.setAttribute('aria-modal','true'); modal.setAttribute('aria-labelledby','deviceWifiTitle');
    modal.innerHTML = `<div class="device-wifi-card">
      <header><div><h3 id="deviceWifiTitle">Reconfigure Wi-Fi</h3><p id="deviceWifiName" class="device-wifi-subtitle"></p></div><button type="button" id="deviceWifiClose" aria-label="Close Wi-Fi settings">✕</button></header>
      <div class="device-wifi-body">
        <section><div class="device-wifi-heading"><h4>Controller connection</h4><button type="button" id="deviceWifiConnect">Connect via Bluetooth</button></div><div class="device-wifi-current"><strong id="deviceWifiCurrentName"></strong><p id="deviceWifiCurrentDetail"></p></div></section>
        <section aria-labelledby="deviceWifiNetworksTitle"><div class="device-wifi-heading"><h4 id="deviceWifiNetworksTitle">Available networks</h4><button type="button" id="deviceWifiScan">Refresh</button></div><div id="deviceWifiNetworks" class="device-wifi-networks"></div><p id="deviceWifiScanHelp"></p></section>
        <form id="deviceWifiForm" class="device-wifi-form" autocomplete="off" novalidate>
          <div><label for="deviceWifiSsid">Network name (SSID)</label><input id="deviceWifiSsid" type="text" placeholder="Select a network or enter its name" spellcheck="false" autocomplete="off" required></div>
          <div><label for="deviceWifiPassword">Wi-Fi password</label><div class="device-wifi-password"><input id="deviceWifiPassword" type="password" placeholder="Enter network password" autocomplete="new-password" required aria-describedby="deviceWifiPasswordHelp"><button type="button" id="deviceWifiPasswordToggle" aria-label="Show Wi-Fi password">Show</button></div><p id="deviceWifiPasswordHelp">8–63 bytes. Password is sent to the controller and is not saved in the desktop app.</p></div>
        </form>
        <div id="deviceWifiStatus" class="device-wifi-status" role="status" aria-live="polite" aria-atomic="true"></div>
      </div>
      <footer><button type="button" id="deviceWifiCancel">Cancel</button><button type="submit" form="deviceWifiForm" id="deviceWifiSave" class="device-wifi-primary">Save &amp; connect</button></footer>
    </div>`;
    document.body.append(modal);
    get('deviceWifiConnect').addEventListener('click', connect);
    get('deviceWifiScan').addEventListener('click', scan);
    get('deviceWifiForm').addEventListener('submit', save);
    get('deviceWifiClose').addEventListener('click', close); get('deviceWifiCancel').addEventListener('click', close);
    get('deviceWifiSsid').addEventListener('input', renderNetworks);
    get('deviceWifiPasswordToggle').addEventListener('click', () => {
      if (get('deviceWifiPassword').type === 'text') hidePassword();
      else { get('deviceWifiPassword').type = 'text'; get('deviceWifiPasswordToggle').textContent = 'Hide'; get('deviceWifiPasswordToggle').setAttribute('aria-label','Hide Wi-Fi password'); }
    });
    modal.addEventListener('click', event => { if (event.target === modal) close(); });
    modal.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } });
    root.addEventListener('ecotrack:bluetooth-disconnected', event => {
      if (!visible() || event.detail?.device_id !== target?.deviceId) return;
      linked = false;
      get('deviceWifiCurrentDetail').textContent = 'Last verified over Bluetooth. Reconnect to check the current network.';
      status('Bluetooth disconnected. Reconnect the controller to check whether the Wi-Fi change completed.', 'error'); renderControls();
    });
  }
  root.EcoTrackDeviceWifi = {mount, open, close};
})(window);
