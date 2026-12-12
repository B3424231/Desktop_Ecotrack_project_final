// ===== ECOTRACK SHARED UTILITIES =====
// ===== SESSION TIMEOUT & INACTIVITY WATCHER =====
let _sessionTimeoutTimer = null;
let _sessionWarningTimer = null;

function getSessionTimeoutSetting(user = null) {
  if (!user) {
    try { user = JSON.parse(localStorage.getItem('ecoTrack_profile_user') || '{}'); }
    catch (_) { user = {}; }
  }
  // A local choice takes priority over profile data fetched later. Zero explicitly disables it.
  for (const value of [(window.EcoTrackAccountStorage || localStorage).getItem('ecoTrack_session_timeout'), user?.session_timeout]) {
    if (value === null || value === undefined) continue;
    const setting = String(value).trim().toLowerCase();
    if (setting === 'never' || setting === '0') return 'Never';
    const minutes = /^(15|30|60)(?: minutes)?$/.exec(setting);
    if (minutes) return minutes[1] + ' minutes';
  }
  return '30 minutes';
}

function getSessionTimeoutMs() {
  const timeoutSetting = getSessionTimeoutSetting();

  if (timeoutSetting === '15 minutes') return 15 * 60 * 1000;
  if (timeoutSetting === '30 minutes') return 30 * 60 * 1000;
  if (timeoutSetting === '60 minutes') return 60 * 60 * 1000;
  if (timeoutSetting === 'Never') return 0; // Disabled
  return 30 * 60 * 1000; // Default: 30 minutes
}

function resetSessionTimeoutTimer() {
  if (_sessionTimeoutTimer !== null) clearTimeout(_sessionTimeoutTimer);
  if (_sessionWarningTimer !== null) clearTimeout(_sessionWarningTimer);
  _sessionTimeoutTimer = null;
  _sessionWarningTimer = null;

  // Do not run timeout on login page
  const path = window.location.pathname.toLowerCase();
  if (path.endsWith('login.html') || path.endsWith('/login')) {
    return;
  }

  const timeoutMs = getSessionTimeoutMs();
  if (timeoutMs === 0) return;

  // Warning 1 minute before timeout
  const warningMs = Math.max(10000, timeoutMs - 60000);
  _sessionWarningTimer = setTimeout(() => {
    if (typeof showEcoTrackToast === 'function') {
      showEcoTrackToast('⚠️ Your session will expire in 1 minute due to inactivity.', 'warning');
    }
  }, warningMs);

  _sessionTimeoutTimer = setTimeout(() => {
    console.warn('[EcoTrack] Session timed out due to inactivity.');
    try {
      localStorage.setItem('ecoTrack_require_login', 'timeout');
      sessionStorage.clear();
    } catch (e) {}
    window.location.href = 'login.html?timeout=true';
  }, timeoutMs);
}

function initSessionTimeoutWatcher() {
  const events = ['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll'];
  events.forEach(event => {
    window.addEventListener(event, resetSessionTimeoutTimer, { passive: true });
  });
  window.addEventListener('storage', event => {
    const timeoutKey = window.EcoTrackAccountStorage ? window.EcoTrackAccountStorage.key('ecoTrack_session_timeout') : 'ecoTrack_session_timeout';
    if (event.key === timeoutKey || event.key === 'ecoTrack_profile_user') resetSessionTimeoutTimer();
  });
  resetSessionTimeoutTimer();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initSessionTimeoutWatcher);
} else {
  initSessionTimeoutWatcher();
}

// Fix keyboard focus routing bug in Chromium/Electron/WebViews on alt-tab window focus
window.addEventListener('focus', () => {
  const active = document.activeElement;
  if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
    active.blur();
    active.focus();
  }
});

// ===== RULE VIOLATION AUDIT HISTORY (Persistent Store) =====
// Ensures that rule violations in Rule Management (benchmarking, rankings, history board)
// are permanently preserved even when a user clears or erases notifications from the Notification page inbox.
const ECOTRACK_VIOLATION_AUDIT_KEY = 'ecoTrack_violation_audit_history';

function getStoredViolationAuditHistory() {
  try {
    const raw = localStorage.getItem(ECOTRACK_VIOLATION_AUDIT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // Sanitize: filter out wake, sleep, schedule, interval, and battery notifications
    return parsed.filter(item => {
      if (!item || item.type === 'controller_installation') return false;
      const text = String(item.content || item.message || '').toLowerCase();
      if (
        text.includes('wake') ||
        text.includes('sleep') ||
        text.includes('schedule') ||
        text.includes('scheduled') ||
        text.includes('scheduler') ||
        text.includes('interval') ||
        text.includes('cycle') ||
        text.includes('battery')
      ) {
        return false;
      }
      return true;
    });
  } catch (_) {
    return [];
  }
}

function saveViolationToAuditHistory(notif) {
  if (!notif || notif.type === 'controller_installation') return;
  try {
    const history = getStoredViolationAuditHistory();
    const rawContent = String(notif.rawContent || notif.content || notif.message || '')
      .replace(/^__INBOX_DISMISSED__\|\|\|/, '')
      .trim();
    if (!rawContent) return;

    // Routine schedule alerts, wake/sleep events, and battery notices are notifications only, NOT compliance violations
    const textLower = rawContent.toLowerCase();
    if (
      textLower.includes('wake') ||
      textLower.includes('sleep') ||
      textLower.includes('schedule') ||
      textLower.includes('scheduled') ||
      textLower.includes('scheduler') ||
      textLower.includes('interval') ||
      textLower.includes('cycle') ||
      textLower.includes('battery')
    ) {
      return;
    }

    const notifId = String(notif.id || notif.pbId || '').trim();
    const dateStr = notif.date || (notif.created ? new Date(notif.created).toISOString().split('T')[0] : new Date().toISOString().split('T')[0]);
    const timeStr = notif.time || (notif.created ? new Date(notif.created).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true }) : '');
    const roomId = notif.room_id || notif.room || notif.roomId || null;
    const ruleId = notif.rule_id || notif.ruleId || null;

    const existsIndex = history.findIndex(h => {
      if (notifId && h.id && String(h.id) === notifId) return true;
      if (h.content === rawContent && h.date === dateStr && String(h.room_id) === String(roomId)) return true;
      return false;
    });

    const entry = {
      id: notifId || `v_hist_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      pbId: notifId,
      room_id: roomId,
      rule_id: ruleId,
      content: rawContent,
      date: dateStr,
      time: timeStr,
      created: notif.created || new Date().toISOString(),
      triggered: true,
      archived: true,
      node_id: notif.node_id || notif.node || null,
      is_dismissed_from_inbox: notif.is_dismissed_from_inbox === true ||
        String(notif.rawContent || notif.content || '').startsWith('__INBOX_DISMISSED__|||') ||
        (existsIndex >= 0 && history[existsIndex].is_dismissed_from_inbox === true)
    };

    if (existsIndex >= 0) {
      history[existsIndex] = { ...history[existsIndex], ...entry };
    } else {
      history.unshift(entry);
    }

    if (history.length > 5000) {
      history.length = 5000;
    }

    localStorage.setItem(ECOTRACK_VIOLATION_AUDIT_KEY, JSON.stringify(history));
  } catch (err) {
    console.warn('[EcoTrack] Failed to save violation to audit history:', err);
  }
}

function clearStoredViolationAuditHistory() {
  try {
    localStorage.removeItem(ECOTRACK_VIOLATION_AUDIT_KEY);
    (window.EcoTrackAccountStorage || localStorage).removeItem('ecoTrack_violationAuditHistory');
  } catch (_) {}
}

function removeViolationFromAuditHistory(notifId) {
  if (!notifId) return;
  try {
    const history = getStoredViolationAuditHistory();
    const updated = history.filter(h => String(h.id) !== String(notifId) && String(h.pbId) !== String(notifId));
    localStorage.setItem(ECOTRACK_VIOLATION_AUDIT_KEY, JSON.stringify(updated));
    (window.EcoTrackAccountStorage || localStorage).setItem('ecoTrack_violationAuditHistory', JSON.stringify(updated));
  } catch (_) {}
}

// Auto-purge stale violation history on initialization (requested reset)
try {
  if (!(window.EcoTrackAccountStorage || localStorage).getItem('ecoTrack_violationHistoryCleaned_v1')) {
    clearStoredViolationAuditHistory();
    (window.EcoTrackAccountStorage || localStorage).setItem('ecoTrack_violationHistoryCleaned_v1', 'true');
  }
} catch (_) {}

window.getStoredViolationAuditHistory = getStoredViolationAuditHistory;
window.saveViolationToAuditHistory = saveViolationToAuditHistory;
window.clearStoredViolationAuditHistory = clearStoredViolationAuditHistory;
window.removeViolationFromAuditHistory = removeViolationFromAuditHistory;

// Keep incomplete location records visible without changing their stored IDs.
window.ensureLocationHierarchy = function(buildings, floors, rooms) {
  const defaultBuilding = () => {
    const id = '__unassigned_building__';
    buildings[id] ||= { id, name: 'Unassigned Locations' };
    return id;
  };
  Object.values(floors).forEach(floor => {
    if (!buildings[floor.building_id]) floor.building_id = defaultBuilding();
  });
  Object.values(rooms).forEach(room => {
    if (floors[room.floor_id]) return;
    const buildingId = buildings[room.building_id] ? room.building_id : defaultBuilding();
    const id = `__general_floor__${buildingId}`;
    floors[id] ||= { id, name: 'Unassigned / General Area', building_id: buildingId };
    room.floor_id = id;
  });
};

