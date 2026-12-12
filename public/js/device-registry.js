(function(root, factory) {
  'use strict';
  const registry = factory();
  if (typeof module === 'object' && module.exports) module.exports = registry;
  else root.EcoTrackDeviceRegistry = registry;
})(typeof window === 'undefined' ? globalThis : window, function() {
  'use strict';
  function status(node) {
    const value = String(node.status || '').trim().toLowerCase();
    if (['online', 'connected'].includes(value)) return 'online';
    if (['offline', 'disconnected'].includes(value)) return 'offline';
    return value === 'sleeping' ? 'sleeping' : 'unknown';
  }
  function attached(node, aircons) {
    return aircons.filter(ac => {
      if (node.monitor_aircon_id && (ac.aircon_id || ac.id) === node.monitor_aircon_id) return true;
      if (ac.controller_node_id) return !!node.db_id && ac.controller_node_id === node.db_id;
      return !!ac.node_id && [node.node_id, node.db_id].filter(Boolean).includes(ac.node_id);
    });
  }
  function signal(value) {
    if (value === null || value === undefined || String(value).trim() === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  function lastSeen(value, now = Date.now()) {
    const time = value ? Date.parse(value) : NaN;
    if (!Number.isFinite(time)) return {label:'Not reported', detail:'No heartbeat recorded'};
    const age = now - time;
    const full = new Date(time).toLocaleString();
    if (age < -60000) return {label:full, detail:'Device clock is ahead'};
    const minutes = Math.floor(Math.max(0, age) / 60000);
    const label = minutes < 1 ? 'Just now' : minutes < 60 ? minutes + 'm ago'
      : minutes < 1440 ? Math.floor(minutes / 60) + 'h ago' : Math.floor(minutes / 1440) + 'd ago';
    return {label, detail:full};
  }
  function matches(node, aircons, query, filter) {
    if (filter !== 'all' && status(node) !== filter) return false;
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return true;
    return [node.node_id, node.name, node.ip_address, node.wifi_ssid, node.room_name, node.building,
      ...attached(node, aircons).flatMap(ac => [ac.name, ac.asset_tag, ac.device_id])]
      .some(value => String(value || '').toLocaleLowerCase().includes(needle));
  }
  function mountDialogs(document) {
    const dialogs = [...document.querySelectorAll('#nodeModal,#viewNodeModal,#editNodeModal,#deleteNodeModal,#pingDeviceModal,#deviceWifiModal')];
    const openers = new Map(), visible = new Set();
    const background = document.querySelector('body > div');
    const focusable = dialog => [...dialog.querySelectorAll('button,input,select,textarea,summary,[tabindex="0"]')]
      .filter(el => !el.disabled && el.type !== 'hidden' && el.getClientRects().length);
    dialogs.forEach(dialog => {
      const title = dialog.querySelector('h3');
      if (title) {
        if (!title.id) title.id = dialog.id + 'Title';
        dialog.setAttribute('aria-labelledby', title.id);
      }
      dialog.setAttribute('tabindex', '-1');
      dialog.querySelectorAll('button').forEach(button => {
        if (button.textContent.trim() === '×') button.setAttribute('aria-label', 'Close dialog');
      });
      dialog.addEventListener('keydown', event => {
        if (event.key !== 'Tab' || dialog.id === 'nodeModal') return;
        const items = focusable(dialog), first = items[0], last = items.at(-1);
        if (!first) { event.preventDefault(); dialog.focus(); return; }
        if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
          event.preventDefault(); last.focus();
        } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      });
    });
    const observer = new MutationObserver(() => {
      const opened = dialogs.filter(dialog => !dialog.classList.contains('hidden'));
      for (const dialog of opened) {
        if (visible.has(dialog)) continue;
        openers.set(dialog, document.activeElement);
        visible.add(dialog);
        const preferred = dialog.querySelector('#cancelDeleteNodeBtn,#editNodeName,#scanBleBtn');
        (preferred || focusable(dialog)[0] || dialog).focus();
      }
      if (background) background.inert = opened.length > 0;
      for (const dialog of [...visible]) {
        if (opened.includes(dialog)) continue;
        visible.delete(dialog);
        if (!opened.length) {
          const opener = openers.get(dialog);
          if (opener?.isConnected && opener.getClientRects().length) opener.focus();
          else document.getElementById('openAddNodeBtn')?.focus();
        }
        openers.delete(dialog);
      }
    });
    dialogs.forEach(dialog => observer.observe(dialog, {attributes:true, attributeFilter:['class']}));
  }
  return {status, attached, signal, lastSeen, matches, mountDialogs};
});
