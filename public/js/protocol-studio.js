/* AC Protocol Studio: browsing is local; only explicit saves change an AC profile. */
(function () {
  'use strict';

  function initializeStudio() {
    const $ = id => document.getElementById(id);
    const system = window.EcoTrackAirconSystem;
    const { AirconProfileManager: profiles, CapabilityEngine: capabilities, ProtocolAdapter: ir, AirconEvents: events, NodeService: nodes } = system || {};
    const catalog = window.EcoTrackBuiltInIrCodes;
    const params = new URLSearchParams(window.location.search);
    const remembered = window.EcoTrackPageState?.read() || {};
    let selectedDeviceId = params.get('id') || (typeof remembered.selectedDeviceId === 'string' ? remembered.selectedDeviceId : '');
    let currentDevice = null;
    let browsing = false;
    let contextRevision = 0;
    let captureContext = '';
    let captured = null;
    let capturePending = false;
    let savingCapture = false;
    let applyingProtocol = false;
    let applyResult = null;

    const protocol = () => $('protocolSelect').value.trim().toUpperCase();
    const savedProtocol = () => String(currentDevice?.configured_protocol ?? currentDevice?.protocol_name ?? currentDevice?.protocol ?? '').trim().toUpperCase();
    const context = () => JSON.stringify([currentDevice?.device_id || '', currentDevice?.node_id || '', currentDevice?.controller_node_id || '', protocol()]);

    function option(select, value, label) {
      const item = document.createElement('option');
      item.value = value;
      item.textContent = label;
      select.appendChild(item);
    }

    function notify(message, tone = 'success') {
      const toast = document.createElement('div');
      toast.className = 'studio-toast';
      toast.dataset.tone = tone;
      toast.textContent = message;
      $('toastContainer').appendChild(toast);
      setTimeout(() => toast.remove(), 5000);
    }

    function captureMessage(message, tone = '') {
      $('captureStatus').textContent = message;
      $('captureStatus').dataset.tone = tone;
    }

    function updateCaptureControls() {
      const unavailable = !currentDevice?.node_id || !ir;
      $('autoDetectBtn').disabled = unavailable || capturePending || savingCapture;
      $('latestLearnedFrameBtn').disabled = unavailable || capturePending || savingCapture;
      $('autoDetectBtn').setAttribute('aria-busy', String(capturePending));
      $('sniffIcon').classList.toggle('hidden', capturePending);
      $('sniffSpinner').classList.toggle('hidden', !capturePending);
      $('sniffLabel').textContent = capturePending ? 'Waiting for capture…' : 'Capture remote';
      $('saveCapturedCodeBtn').disabled = savingCapture || capturePending || !captured?.frame.raw_data ||
        captured.deviceId !== currentDevice?.device_id;
      $('saveCapturedCodeBtn').textContent = savingCapture ? 'Saving…' : 'Save captured code';
      $('learnedCommandName').disabled = savingCapture;
    }

    function clearCapture() {
      captured = null;
      $('savedCodeSelect').value = '';
      $('learnedFramePanel').classList.add('hidden');
      $('learnedFrameRaw').value = '';
      $('learnedFrameRaw').placeholder = '';
      $('learnedFrameSummary').textContent = '';
      $('learnedCommandName').value = 'REMOTE_CAPTURE';
      updateCaptureControls();
    }

    function syncCaptureContext(force = false) {
      const next = context();
      if (!force && next === captureContext) return;
      captureContext = next;
      contextRevision += 1;
      clearCapture();
      captureMessage(currentDevice?.node_id
        ? 'Point the AC remote at the controller, then start a capture.'
        : 'Select an AC linked to a controller to capture a remote.');
    }

    function showFrame(frame, commandName = 'REMOTE_CAPTURE', savedCode = null, preserveName = false) {
      const previousName = $('learnedCommandName').value;
      captured = { frame, deviceId: currentDevice.device_id, savedCodeId: savedCode?.id || '' };
      $('savedCodeSelect').value = savedCode?.id || '';
      $('learnedCommandName').value = preserveName ? previousName : commandName;
      $('learnedFramePanel').classList.remove('hidden');
      $('learnedFrameRaw').value = frame.raw_data || '';
      $('learnedFrameRaw').placeholder = frame.raw_data ? '' : 'Decoded state only. Capture the remote to record raw timings.';
      const origin = savedCode ? (savedCode.local_only ? 'Saved on this desktop' : 'Shared saved capture') : 'Captured remote frame';
      $('learnedFrameSummary').textContent = [origin, commandName, frame.protocol || frame.raw_type || 'Unrecognized signal', frame.hex].filter(Boolean).join(' · ');
      updateCaptureControls();
    }

    function savedCodes() {
      return currentDevice && ir ? ir.getCommandsForDevice(currentDevice.device_id)
        .filter(code => String(code.protocol || '').trim().toUpperCase() === protocol()) : [];
    }

    function showSaved(code, preserveName = false) {
      showFrame({ ...(code.capture || {}), protocol: code.protocol, raw_data: code.raw_data }, code.command_type, code, preserveName);
    }

    function renderSavedCodes() {
      syncCaptureContext();
      const select = $('savedCodeSelect');
      select.innerHTML = '';
      option(select, '', 'Select a saved capture');
      const codes = savedCodes();
      for (const code of codes) option(select, code.id,
        code.command_type + ' · ' + code.protocol + ' · ' + (code.local_only ? 'This desktop only' : code.source_platform === 'mobile' ? 'Mobile' : 'Desktop'));
      const storage = ir?.getStorageStatus() || { ready: false, error: 'IR storage is unavailable. Reload to try again.' };
      select.disabled = !currentDevice || !storage.ready || !!storage.error || !codes.length;
      const sharedCount = codes.filter(code => !code.local_only).length;
      const localCount = codes.length - sharedCount;
      $('savedCodeStatus').textContent = !currentDevice ? 'Select an AC to view its saved captures.' :
        storage.error || (!storage.ready ? 'Loading shared IR codes…' :
          !codes.length ? 'No saved remote captures for ' + protocol() + '. Capture the remote to add one.' :
            sharedCount + ' shared IR ' + (sharedCount === 1 ? 'code' : 'codes') + ' for this AC · ' + protocol() +
            (localCount ? ' · ' + localCount + ' saved on this desktop only' : '') + '.');
      if (!currentDevice || !storage.ready || storage.error) {
        if (captured?.savedCodeId) clearCapture();
        return;
      }
      const previous = codes.find(code => code.id === captured?.savedCodeId);
      if (previous) showSaved(previous, true);
      else if (captured?.savedCodeId) clearCapture();
      else if (!captured && codes.length === 1) showSaved(codes[0]);
    }

    function renderApplyState() {
      const selected = protocol();
      const supported = !!catalog?.protocols[selected];
      const applied = !!currentDevice && savedProtocol() === selected;
      $('applyProtocolBtn').disabled = applyingProtocol || !currentDevice?.aircon_id || !supported || applied;
      $('applyProtocolBtn').textContent = applyingProtocol ? 'Applying…' : applied ? 'Applied' : 'Apply protocol';
      $('applyProtocolBtn').setAttribute('aria-busy', String(applyingProtocol));
      const result = applyResult?.deviceId === currentDevice?.device_id && applyResult?.protocol === selected ? applyResult : null;
      $('applyProtocolStatus').dataset.tone = result?.tone || '';
      $('applyProtocolStatus').textContent = result?.message || (!currentDevice?.aircon_id
        ? 'Select an AC unit to apply this protocol.'
        : !supported ? 'Choose a supported protocol before applying.'
          : applied ? selected + ' is saved for this AC.'
            : 'Save ' + selected + ' as the protocol for ' + (currentDevice.name || currentDevice.device_id) + '.');
    }

    function renderCodes() {
      const selected = protocol();
      const entry = catalog?.protocols[selected];
      const select = $('builtInCommandSelect');
      const previous = select.value;
      select.innerHTML = '';
      for (const command of entry?.commands || []) option(select, command.command_type,
        'Cool · ' + command.state.temperature + '°C · Auto fan');
      select.disabled = !entry?.commands.length;
      const command = entry?.commands.find(row => row.command_type === previous) ||
        entry?.commands.find(row => row.command_type === 'COOL_24C') || entry?.commands[0];
      if (command) select.value = command.command_type;
      const source = catalog?.sources[entry?.source];
      const sourceName = source ? source.name + ' ' + source.version : 'Unavailable';
      $('libraryBadge').textContent = sourceName;
      $('builtInCodeStatus').textContent = command
        ? entry.commands.length + ' built-in commands · ' + sourceName + ' · No remote capture required.'
        : 'No built-in frame is available for this exact protocol: ' + (selected || 'unselected') + '.';
      $('builtInCodeHex').value = command?.hex || '';
      $('builtInCodeRaw').value = command?.raw_data || '';
      $('builtInCodeDetails').textContent = command
        ? command.bits + ' bits · ' + command.carrier_hz / 1000 + ' kHz · ' + command.raw_count +
          ' timings · Model: ' + entry.model + ' · Power ' + (entry.power_behavior === 'unchanged' ? 'unchanged (no toggle)' : 'ON')
        : '';
      const link = $('builtInCodeSource');
      link.classList.toggle('hidden', !entry);
      if (entry) link.setAttribute('href', entry.source_url);
      else link.removeAttribute('href');
      renderApplyState();
    }

    function renderCapabilities() {
      const container = $('dynamicCapabilityTags');
      container.innerHTML = '';
      const selected = protocol();
      const supported = capabilities?.getSupportedProtocols().some(item => item.protocol_name === selected);
      if (!supported) {
        container.textContent = 'Capabilities are unavailable for this exact protocol.';
        return;
      }
      // Preview the selected protocol, without carrying another protocol's device overrides.
      const caps = capabilities.getCapabilities(selected);
      const labels = [];
      if (caps.temperature_step) labels.push(caps.min_temp + '–' + caps.max_temp + '°C · ' + caps.temperature_step + '° steps');
      if (caps.modes?.length) labels.push('Modes: ' + caps.modes.join(', '));
      if (caps.fans?.length) labels.push('Fan: ' + caps.fans.join(', '));
      for (const feature of ['turbo', 'eco', 'swing', 'sleep', 'timer']) {
        if (caps[feature]) labels.push(feature[0].toUpperCase() + feature.slice(1));
      }
      for (const label of labels) {
        const tag = document.createElement('span');
        tag.className = 'studio-capability';
        tag.textContent = label;
        container.appendChild(tag);
      }
    }

    function chooseProtocol(value) {
      const selected = String(value || '').trim().toUpperCase();
      const select = $('protocolSelect');
      if (selected && ![...select.options].some(item => item.value === selected)) option(select, selected, 'Captured ' + selected);
      if (selected) select.value = selected;
      renderCodes();
      renderCapabilities();
      renderSavedCodes();
    }

    function renderTarget() {
      $('targetProtocolBadge').textContent = savedProtocol() || 'Not configured';
      $('targetNodeBadge').textContent = currentDevice && (currentDevice.node_id || currentDevice.controller_node_id)
        ? window.ecoDeviceIdentifier({ node_id: currentDevice.node_id, db_id: currentDevice.controller_node_id }, profiles.getAll())
        : 'No controller';
      $('targetSelectionStatus').textContent = !profiles
        ? 'The AC service could not load. Reload this page to try again.'
        : !currentDevice
          ? 'Browse built-in codes without an AC. Register and link a controller to apply protocols or save captures.'
          : 'Changes apply to ' + (currentDevice.name || currentDevice.device_id) + '. Browsing does not change the saved protocol.';
      renderApplyState();
      updateCaptureControls();
    }

    function refreshDevices() {
      const aircons = profiles?.getControllable() || [];
      const controllers = nodes?.getNodes() || [];
      const findController = identity => {
        if (!identity) return null;
        for (const key of ['db_id', 'node_id', 'name']) {
          const matches = controllers.filter(node => node[key] === identity);
          if (matches.length) return matches.length === 1 ? matches[0] : null;
        }
        return null;
      };
      const requested = selectedDeviceId || currentDevice?.device_id || aircons[0]?.device_id || '';
      const target = aircons.find(ac => [ac.device_id, ac.aircon_id, ac.node_id].includes(requested)) ||
        (!params.has('id') ? aircons[0] : null);
      const select = $('targetDeviceSelect');
      select.innerHTML = '';
      select.disabled = !aircons.length;
      if (!target) option(select, '', aircons.length ? 'Requested AC is unavailable. Select another unit.' : 'No AC units linked to registered controllers');
      for (const ac of aircons) {
        const controller = findController(ac.controller_node_id) || findController(ac.node_id);
        option(select, ac.device_id, (controller?.name?.trim() || 'Unnamed controller') + ' | AC unit: ' + (ac.name?.trim() || 'Unnamed AC unit'));
      }
      const changed = currentDevice?.device_id !== target?.device_id;
      currentDevice = target || null;
      select.value = target?.device_id || '';
      if (changed) browsing = false;
      if (target) {
        selectedDeviceId = target.device_id;
        window.EcoTrackPageState?.save({ selectedDeviceId });
        if (!browsing) chooseProtocol(savedProtocol());
      }
      syncCaptureContext();
      renderSavedCodes();
      renderTarget();
    }

    async function applyProtocol() {
      const target = currentDevice;
      const selected = protocol();
      if (applyingProtocol || !target?.aircon_id || !catalog?.protocols[selected] || savedProtocol() === selected) return;
      applyingProtocol = true;
      applyResult = null;
      renderApplyState();
      try {
        const saved = await profiles.save({ ...target, protocol: selected, protocol_name: selected, configured_protocol: selected });
        if (saved?.aircon_id !== target.aircon_id || saved?.protocol_name !== selected) throw new Error('The selected AC protocol save was not confirmed.');
        applyResult = { deviceId: target.device_id, protocol: selected, tone: 'success', message: selected + ' saved for ' + (target.name || target.device_id) + '.' };
        if (currentDevice?.device_id === target.device_id) {
          currentDevice = saved;
          if (protocol() === selected) browsing = false;
          renderTarget();
        }
      } catch (error) {
        applyResult = { deviceId: target.device_id, protocol: selected, tone: 'error', message: error.message || 'The protocol could not be saved. Try again.' };
      } finally {
        applyingProtocol = false;
        renderApplyState();
      }
    }

    async function requestCapture(latest = false) {
      if (!currentDevice?.node_id || capturePending || savingCapture) return;
      const target = currentDevice;
      const revision = contextRevision;
      capturePending = true;
      captureMessage(latest ? 'Loading the latest captured frame…' : 'Listening. Point the remote at the controller and press a button.');
      updateCaptureControls();
      try {
        const frame = await (latest ? ir.getLatestLearned(target.node_id) : ir.sniffProtocol(target.node_id));
        // Also reject a response after leaving and returning to the original selection.
        if (revision !== contextRevision) return;
        if (!frame?.success) throw new Error(frame?.message || 'No remote frame is available. Try another capture.');
        const detected = String(frame.protocol || frame.raw_type || '').trim().toUpperCase();
        if (detected) {
          browsing = true;
          chooseProtocol(detected);
        }
        showFrame(frame);
        captureMessage(frame.raw_data
          ? 'Frame received. Review the command name, then save this capture.'
          : 'Decoded state received without raw timings. Capture the remote again to save a code.', frame.raw_data ? 'success' : '');
      } catch (error) {
        if (revision === contextRevision) captureMessage(error.message || 'Remote capture failed. Try again.', 'error');
      } finally {
        capturePending = false;
        updateCaptureControls();
      }
    }

    async function saveCapture() {
      if (savingCapture || capturePending || !currentDevice || !captured?.frame.raw_data || captured.deviceId !== currentDevice.device_id) return;
      const target = currentDevice;
      const frame = captured.frame;
      const revision = contextRevision;
      const commandType = $('learnedCommandName').value.trim().toUpperCase();
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(commandType)) {
        captureMessage('Use a command name starting with a letter, followed by letters, numbers or underscores.', 'error');
        $('learnedCommandName').focus();
        return;
      }
      savingCapture = true;
      updateCaptureControls();
      try {
        await ir.saveCommand({ device_id: target.device_id, command_type: commandType,
          protocol: frame.protocol || frame.raw_type, raw_data: frame.raw_data, capture: frame });
        if (revision === contextRevision) {
          renderSavedCodes();
          captureMessage('Captured IR code saved and shared.', 'success');
        }
        notify('Captured IR code saved for ' + (target.name || target.device_id) + '.');
      } catch (error) {
        if (revision === contextRevision) captureMessage(error.message || 'The IR code was not saved. Try again.', 'error');
        else notify(error.message || 'The IR code was not saved.', 'error');
      } finally {
        savingCapture = false;
        updateCaptureControls();
      }
    }

    const tabs = [...document.querySelectorAll('[data-studio-tab]')];
    function activateTab(name, focus = false) {
      for (const tab of tabs) {
        const active = tab.dataset.studioTab === name;
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;
        $('studio-' + tab.dataset.studioTab).hidden = !active;
        if (active && focus) tab.focus();
      }
      window.EcoTrackPageState?.save({ studioTab: name });
    }
    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => activateTab(tab.dataset.studioTab));
      tab.addEventListener('keydown', event => {
        const destinations = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index - 1 + tabs.length) % tabs.length, Home: 0, End: tabs.length - 1 };
        if (!(event.key in destinations)) return;
        event.preventDefault();
        activateTab(tabs[destinations[event.key]].dataset.studioTab, true);
      });
    });
    activateTab(remembered.studioTab === 'captures' ? 'captures' : 'library');

    $('applyProtocolBtn').addEventListener('click', applyProtocol);
    $('builtInCommandSelect').addEventListener('change', renderCodes);
    $('protocolSelect').addEventListener('change', () => {
      browsing = true;
      syncCaptureContext(true);
      renderCodes();
      renderCapabilities();
      renderSavedCodes();
    });
    $('targetDeviceSelect').addEventListener('change', event => {
      selectedDeviceId = event.target.value;
      browsing = false;
      refreshDevices();
    });
    $('autoDetectBtn').addEventListener('click', () => requestCapture());
    $('latestLearnedFrameBtn').addEventListener('click', () => requestCapture(true));
    $('saveCapturedCodeBtn').addEventListener('click', saveCapture);
    $('savedCodeSelect').addEventListener('change', event => {
      const storage = ir?.getStorageStatus();
      const code = storage?.ready && !storage.error && savedCodes().find(row => row.id === event.target.value);
      if (code) showSaved(code);
      else clearCapture();
    });

    const supported = capabilities?.getSupportedProtocols() || [];
    for (const entry of supported) option($('protocolSelect'), entry.protocol_name, entry.label || entry.protocol_name);
    if (supported.length) $('protocolSelect').value = supported[0].protocol_name;
    $('protocolSelect').disabled = !supported.length;
    $('studioLibraryCount').textContent = supported.length + ' protocols';
    renderCodes();
    renderCapabilities();
    refreshDevices();
    for (const event of ['hardware:updated', 'aircon:saved', 'aircon:deleted', 'aircon:updated', 'aircons:synced', 'devices:synced', 'node:updated']) events?.on(event, refreshDevices);
    events?.on('ir:updated', renderSavedCodes);
    window.addEventListener('storage', event => {
      if (['ecoTrack_nodes', 'ecoTrack_aircons'].includes(event.key)) refreshDevices();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initializeStudio, { once: true });
  else initializeStudio();
})();
