// ===== RULES ENGINE LOGIC =====

// Initialize Database Clients
let sb = window.supabaseClient || window.sb;

let rules = [];
let editingRuleId = null;
let ruleSavePending = false;
const ruleTogglePending = new Set();

async function persistRuleEnabled(ids, enabled) {
  const api = window.EcoTrackRulePersistence;
  if (!api) throw new Error('Reload this page before saving rule changes.');
  if (window.electron?.invoke) {
    const result = await window.electron.invoke('rule-toggle', {ids, enabled});
    if (!result?.success) throw new Error(result?.error || 'Rule status could not be saved.');
    return api.assertToggle(result.data, ids, enabled);
  }
  return api.setEnabled(window.supabaseClient || window.sb, ids, enabled);
}
let rooms = {};
let nodes = {};
let buildings = {};
let floors = {};
let currentFilter = 'all';
let pendingDeleteRuleId = null;
let pendingDeleteAllRules = false;
let autoEvalTimerId = null;
let historyTrendChart = null;
let alertLocationDirectory = [];
const alertLocationLevels = [
  {select:'alertBuilding', name:'buildingName', key:'buildingKey', all:'All buildings'},
  {select:'alertFloor', name:'floorName', key:'floorKey', all:'All floors'},
  {select:'alertRoom', name:'roomName', key:'roomKey', all:'All rooms'}
];
let currentViolationHistory = [];
let violationHistoryCurrentPage = 1;
const violationHistoryPageSize = 20;
let rulesCurrentPage = 1;
const RULES_PAGE_SIZE = 20;
let violationHistorySearchQuery = '';
let violationHistorySeverityFilter = 'all';
let rulesPageHasContent = false;
let rulesInitialLoadingTimer = null;

function showRulesInitialLoading() {
  const skeletons = window.EcoTrackSkeletons;
  const loading = document.getElementById('rulesLoadingState');
  if (rulesPageHasContent || rulesInitialLoadingTimer || !skeletons || !loading) return;
  loading.classList.remove('hidden');
  loading.setAttribute('aria-busy', 'true');
  const content = document.getElementById('ruleBenchmarkingSection');
  content?.setAttribute('aria-busy', 'true');
  // Match the shared loading deadline, including the first location request.
  rulesInitialLoadingTimer = setTimeout(() => showRulesInitialLoadError(
    new Error('Rules are taking too long to load. Check your connection and retry.')), 20000);
  skeletons.renderTableSkeleton('violationHistoryTableBody', { rows: 5, cols: 10,
    colWidths: ['w-5','w-24','w-20','w-14','w-16','w-20','w-20','w-12','w-14','w-10'] });
  skeletons.renderTableSkeleton('rulesTableBody', { rows: 5, cols: 11 });
}

function finishRulesInitialLoading() {
  rulesPageHasContent = true;
  clearTimeout(rulesInitialLoadingTimer);
  rulesInitialLoadingTimer = null;
  const loading = document.getElementById('rulesLoadingState');
  if (loading) {
    loading.classList.add('hidden');
    loading.setAttribute('aria-busy', 'false');
    loading.replaceChildren();
  }
  const content = document.getElementById('ruleBenchmarkingSection');
  content?.setAttribute('aria-busy', 'false');
}

function showRulesInitialLoadError(error) {
  if (rulesPageHasContent) return;
  clearTimeout(rulesInitialLoadingTimer);
  rulesInitialLoadingTimer = null;
  document.getElementById('rulesLoadingState')?.classList.add('hidden');
  document.getElementById('ruleBenchmarkingSection')?.setAttribute('aria-busy', 'false');
  document.getElementById('violationHistoryPageInfo').textContent = 'Alert history unavailable';
  window.EcoTrackSkeletons?.renderLoadingError('violationHistoryTableBody', error);
  window.EcoTrackSkeletons?.renderLoadingError('rulesTableBody', error);
}

document.addEventListener('DOMContentLoaded', async () => {
  try { await initializeRulesPage(); } catch (error) { showRulesInitialLoadError(error); }
});

window.addEventListener('page:init', async () => {
  if (document.getElementById('rulesTableBody')) {
    try { await initializeRulesPage(); } catch (error) { showRulesInitialLoadError(error); }
  }
});

// Only the requested bulk actions bounce; their existing handlers run immediately.
document.addEventListener('click', (event) => {
  const button = event.target.closest?.('#deactivateAllRulesBtn, #clearRulesBtn');
  if (!button || button.disabled || !button.closest('#activeRulesModal')) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || typeof button.animate !== 'function') return;
  button.getAnimations().forEach(animation => { if (animation.id === 'rule-action-bounce') animation.cancel(); });
  const animation = button.animate([
    { transform: 'scale(1)' },
    { transform: 'scale(0.94)', offset: 0.22 },
    { transform: 'scale(1.035)', offset: 0.6 },
    { transform: 'scale(1)' }
  ], { duration: 280, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)' });
  animation.id = 'rule-action-bounce';
}, true);

async function initializeRulesPage() {
  if (!sb) sb = window.supabaseClient || window.sb;
  const saved = window.EcoDataBus?.getCached('rules:view');
  if (saved) {
    ({ rules, rooms, nodes, buildings, floors } = saved);
    displayRules();
    await initRuleComplianceBenchmarking(saved.benchmark);
  }
  showRulesInitialLoading();
  // Load rooms and nodes
  await loadRoomsAndNodes();
  
  // Setup event listeners
  const viewActiveRulesBtn = document.getElementById('viewActiveRulesBtn');
  if (viewActiveRulesBtn) viewActiveRulesBtn.addEventListener('click', openActiveRulesModal);

  const headerAddRuleBtn = document.getElementById('headerAddRuleBtn');
  if (headerAddRuleBtn) headerAddRuleBtn.addEventListener('click', openRuleModal);

  const closeActiveRulesModalEl = document.getElementById('closeActiveRulesModal');
  if (closeActiveRulesModalEl) closeActiveRulesModalEl.addEventListener('click', closeActiveRulesModal);

  const activeRulesModal = document.getElementById('activeRulesModal');
  if (activeRulesModal) {
    activeRulesModal.addEventListener('click', (e) => {
      if (e.target.id === 'activeRulesModal') {
        closeActiveRulesModal();
      }
    });
  }

  const addRuleBtn = document.getElementById('addRuleBtn');
  if (addRuleBtn) addRuleBtn.addEventListener('click', openRuleModal);
  
  const closeRuleModalEl = document.getElementById('closeRuleModal');
  if (closeRuleModalEl) closeRuleModalEl.addEventListener('click', closeRuleModal);
  
  const closeRuleModalBtn = document.getElementById('closeRuleModalBtn');
  if (closeRuleModalBtn) closeRuleModalBtn.addEventListener('click', closeRuleModal);
  
  const saveRuleBtn = document.getElementById('saveRuleBtn');
  if (saveRuleBtn) saveRuleBtn.addEventListener('click', saveRule);
  
  const ruleType = document.getElementById('ruleType');
  if (ruleType) ruleType.addEventListener('change', onRuleTypeChange);
  
  const ruleBuilding = document.getElementById('ruleBuilding');
  if (ruleBuilding) ruleBuilding.addEventListener('change', onBuildingSelected);
  
  const ruleFloor = document.getElementById('ruleFloor');
  if (ruleFloor) ruleFloor.addEventListener('change', onFloorSelected);
  
  const ruleRoom = document.getElementById('ruleRoom');
  if (ruleRoom) ruleRoom.addEventListener('change', onRoomSelected);

  const clearRulesBtn = document.getElementById('clearRulesBtn');
  if (clearRulesBtn) clearRulesBtn.addEventListener('click', requestClearAllRules);

  const deactivateAllRulesBtn = document.getElementById('deactivateAllRulesBtn');
  if (deactivateAllRulesBtn) deactivateAllRulesBtn.addEventListener('click', deactivateAllRules);
  
  // Filter buttons setup
  document.querySelectorAll('.ruleFilterBtn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      document.querySelectorAll('.ruleFilterBtn').forEach(b => {
        b.className = 'ruleFilterBtn px-4 py-1.5 border border-[#10b981] dark:border-[#10b981]/40 text-gray-500 dark:text-gray-400 hover:border-[#10b981] rounded-[10px] text-xs font-bold transition-colors cursor-pointer';
      });
      e.target.className = 'ruleFilterBtn px-4 py-1.5 bg-[#18392B] dark:bg-[#10b981] text-white border border-[#18392B] dark:border-[#10b981]/20 rounded-[10px] text-xs font-bold transition-colors cursor-pointer';
      currentFilter = e.target.dataset.filter || 'all';
      rulesCurrentPage = 1;
      displayRules();
    });
  });

  // Setup Active Rules Modal Pagination Buttons
  const rPrevBtn = document.getElementById('rulesPrevPageBtn');
  if (rPrevBtn) {
    rPrevBtn.addEventListener('click', () => {
      if (rulesCurrentPage > 1) {
        rulesCurrentPage--;
        displayRules();
      }
    });
  }
  const rNextBtn = document.getElementById('rulesNextPageBtn');
  if (rNextBtn) {
    rNextBtn.addEventListener('click', () => {
      rulesCurrentPage++;
      displayRules();
    });
  }
  
  // Close modal when clicking outside
  const ruleModal = document.getElementById('ruleModal');
  if (ruleModal) {
    ruleModal.addEventListener('click', (e) => {
      if (e.target.id === 'ruleModal') {
        closeRuleModal();
      }
    });
  }
  
  // Setup confirmation modal listeners
  const confirmDeleteBtn = document.getElementById('confirmDeleteBtn');
  if (confirmDeleteBtn) confirmDeleteBtn.addEventListener('click', confirmDelete);
  
  const cancelDeleteBtn = document.getElementById('cancelDeleteBtn');
  if (cancelDeleteBtn) cancelDeleteBtn.addEventListener('click', cancelDelete);
  
  const confirmDeleteModal = document.getElementById('confirmDeleteModal');
  if (confirmDeleteModal) {
    confirmDeleteModal.addEventListener('click', (e) => {
      if (e.target.id === 'confirmDeleteModal') {
        cancelDelete();
      }
    });
  }

  // Close action menus when clicking outside
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.action-menu') && !e.target.closest('.actionDropdownBtn')) {
      document.querySelectorAll('.action-menu').forEach(menu => {
        menu.classList.add('hidden');
      });
    }
  });

  document.getElementById('newRoomRule')?.addEventListener('click', openRuleModal);

  // Setup Violation History Search & Filter
  const vSearch = document.getElementById('violationHistorySearch');
  if (vSearch) {
    vSearch.addEventListener('input', (e) => {
      violationHistorySearchQuery = e.target.value;
      violationHistoryCurrentPage = 1;
      renderViolationHistoryTable();
    });
  }

  const vSeverity = document.getElementById('violationHistorySeverityFilter');
  if (vSeverity) {
    vSeverity.addEventListener('change', (e) => {
      violationHistorySeverityFilter = e.target.value;
      violationHistoryCurrentPage = 1;
      renderViolationHistoryTable();
    });
  }

  alertLocationLevels.forEach((level, index) => {
    document.getElementById(level.select)?.addEventListener('change', () => {
      for (const child of alertLocationLevels.slice(index + 1)) {
        const select = document.getElementById(child.select);
        if (select.value) {
          select.value = '';
          select.dispatchEvent(new Event('input', {bubbles:true}));
        }
      }
      violationHistoryCurrentPage = 1;
      renderViolationHistoryTable();
    });
  });

  // Setup Violation History Pagination Buttons
  const vPrevBtn = document.getElementById('violationPrevPageBtn');
  if (vPrevBtn) {
    vPrevBtn.addEventListener('click', () => {
      if (violationHistoryCurrentPage > 1) {
        violationHistoryCurrentPage--;
        renderViolationHistoryTable();
      }
    });
  }

  const vNextBtn = document.getElementById('violationNextPageBtn');
  if (vNextBtn) {
    vNextBtn.addEventListener('click', () => {
      violationHistoryCurrentPage++;
      renderViolationHistoryTable();
    });
  }

  // Setup Violation Details Modal
  const closeVModal = document.getElementById('closeViolationDetailModal');
  if (closeVModal) closeVModal.addEventListener('click', closeViolationDetailModal);

  const closeVModalBtn = document.getElementById('closeViolationDetailModalBtn');
  if (closeVModalBtn) closeVModalBtn.addEventListener('click', closeViolationDetailModal);

  const vModal = document.getElementById('violationDetailModal');
  if (vModal) {
    vModal.addEventListener('click', (e) => {
      if (e.target.id === 'violationDetailModal') {
        closeViolationDetailModal();
      }
    });
  }

  // Setup Clear Violation History Modal & Button
  const clearVHistBtn = document.getElementById('clearViolationHistoryBtn');
  if (clearVHistBtn) {
    clearVHistBtn.addEventListener('click', showClearViolationHistoryModal);
  }

  const cancelClearVHistBtn = document.getElementById('cancelClearViolationHistoryBtn');
  if (cancelClearVHistBtn) {
    cancelClearVHistBtn.addEventListener('click', hideClearViolationHistoryModal);
  }

  const confirmClearVHistBtn = document.getElementById('confirmClearViolationHistoryBtn');
  if (confirmClearVHistBtn) {
    confirmClearVHistBtn.addEventListener('click', executeClearViolationHistory);
  }

  const clearVModal = document.getElementById('confirmClearViolationHistoryModal');
  if (clearVModal) {
    clearVModal.addEventListener('click', (e) => {
      if (e.target.id === 'confirmClearViolationHistoryModal') {
        hideClearViolationHistoryModal();
      }
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const confirmDeleteModal = document.getElementById('confirmDeleteModal');
      if (confirmDeleteModal && !confirmDeleteModal.classList.contains('hidden') && confirmDeleteModal.style.display !== 'none') {
        cancelDelete();
        return;
      }
      const clearModal = document.getElementById('confirmClearViolationHistoryModal');
      if (clearModal && !clearModal.classList.contains('hidden') && clearModal.style.display !== 'none') {
        hideClearViolationHistoryModal();
        return;
      }
      const ruleModal = document.getElementById('ruleModal');
      if (ruleModal && ruleModal.style.display !== 'none') {
        closeRuleModal();
        return;
      }
      const activeRulesModal = document.getElementById('activeRulesModal');
      if (activeRulesModal && activeRulesModal.style.display !== 'none') {
        closeActiveRulesModal();
        return;
      }
      closeViolationDetailModal();
    }
  });

  window.addEventListener('theme:changed', () => {
    if (typeof initRuleComplianceBenchmarking === 'function') {
      initRuleComplianceBenchmarking();
    }
  });

  // Close action menus when scrolling table or window
  window.addEventListener('scroll', () => {
    document.querySelectorAll('.action-menu').forEach(menu => {
      menu.classList.add('hidden');
    });
  }, true);

  // Data fetching via EcoDataBus with Stale-While-Revalidate caching
  async function loadRulesWithSWR(forceRefresh = false) {
    if (window.EcoDataBus) {
      if (!window.EcoDataBus.getCached('rules:data') && window.EcoTrackSkeletons) {
        showRulesInitialLoading();
      }

      await window.EcoDataBus.query('rules:data', async () => {
        await loadRulesFromDB();
        return rules;
      }, { forceRefresh });
    } else {
      await loadRulesFromDB();
      displayRules();
      await initRuleComplianceBenchmarking();
    }
  }

  if (window.EcoDataBus) {
    window.EcoDataBus.onQuery('rules:data', {
      onStart: ({ isBackground }) => {
        if (!isBackground && window.EcoTrackSkeletons) {
          showRulesInitialLoading();
        }
      },
      onSuccess: async (payload) => {
        if (payload && Array.isArray(payload.data)) {
          rules = payload.data;
        }
        displayRules();
        await initRuleComplianceBenchmarking();
        const rBody = document.getElementById('rulesTableBody');
        const vBody = document.getElementById('violationHistoryTableBody');
        if (rBody) { rBody.classList.remove('eco-content-fade-in'); void rBody.offsetWidth; rBody.classList.add('eco-content-fade-in'); }
        if (vBody) { vBody.classList.remove('eco-content-fade-in'); void vBody.offsetWidth; vBody.classList.add('eco-content-fade-in'); }
      },
      onError: ({ error }) => showRulesInitialLoadError(error)
    });

    window.EcoDataBus.on('data:invalidated', (p) => {
      if (p && p.key === 'rules:data') {
        loadRulesWithSWR(true);
      }
    });
  }

  await loadRulesWithSWR();

  // Background polling for benchmark stats updates
  if (!window._ruleBenchmarkInterval) {
    window._ruleBenchmarkInterval = setInterval(() => {
      initRuleComplianceBenchmarking();
    }, 20000);
  }

  window.addEventListener('themeChanged', () => {
    initRuleComplianceBenchmarking();
  });

  window.addEventListener('notification:triggered', () => {
    initRuleComplianceBenchmarking();
  });

  // Automatic background rule monitoring is handled globally by global-notifications.js
  if (autoEvalTimerId) {
    clearInterval(autoEvalTimerId);
    autoEvalTimerId = null;
  }
}

// ===== AUTOMATIC RULES EVALUATION ENGINE (Delegates to Global Engine) =====
async function syncTriggeredNotifications() {
  if (typeof startGlobalRuleChecker === 'function') {
    await startGlobalRuleChecker();
  }
}

// ===== DATA LOADING & CRUD =====
async function loadRoomsAndNodes() {
  try {
    let roomRecords = [];
    let floorRecords = [];
    let buildingRecords = [];
    let nodeRecords = [];

    let ipcLoaded = false;
    if (window.electron && typeof window.electron.invoke === 'function') {
      try {
        const sRes = await window.electron.invoke('scheduler-fetch-data');
        if (sRes && sRes.success) {
          roomRecords = sRes.rooms || [];
          floorRecords = sRes.floors || [];
          buildingRecords = sRes.buildings || [];
          nodeRecords = sRes.nodes || [];
          ipcLoaded = true;
        }
      } catch (ipcErr) {
        console.warn('IPC scheduler-fetch-data error in loadRoomsAndNodes:', ipcErr);
      }
    }

    if (!ipcLoaded && sb) {
      const [rRes, fRes, bRes, nRes] = await Promise.all([
        sb.from('rooms').select('*').order('created', { ascending: false }),
        sb.from('floors').select('*').order('created'),
        sb.from('buildings').select('*').order('created'),
        sb.from('nodes').select('*')
      ]);
      roomRecords = rRes.data || [];
      floorRecords = fRes.data || [];
      buildingRecords = bRes.data || [];
      nodeRecords = nRes.data || [];
    }
    
    rooms = {};
    nodes = {};
    buildings = {};
    floors = {};
    
    buildingRecords.forEach(b => {
      buildings[b.id] = { id: b.id, name: b.name };
    });
    
    floorRecords.forEach(f => {
      floors[f.id] = { id: f.id, name: f.name, building_id: f.building_id };
    });
    
    roomRecords.forEach(record => {
      // Room identity comes from the rooms records, independently of node names.
      if (!record.id || !(record.name || '').trim()) {
        return;
      }

      const roomNodes = nodeRecords
        .filter(n => n.room_id === record.id)
        .map(n => ({
          id: n.name, // Hardware ID
          pb_id: n.id,
          name: n.name,
          room: record.id,
          roomName: record.name
        }));
      
      let floorName = 'N/A';
      let buildingName = 'N/A';
      let floorId = record.floor_id || '';
      let buildingId = '';
      
      if (floorId && floors[floorId]) {
        floorName = floors[floorId].name;
        buildingId = floors[floorId].building_id || '';
        if (buildingId && buildings[buildingId]) {
          buildingName = buildings[buildingId].name;
        }
      }
        
      rooms[record.id] = {
        id: record.id,
        name: record.name,
        floor_id: floorId,
        floorName: floorName,
        building_id: buildingId,
        buildingName: buildingName,
        nodes: roomNodes
      };
      
      roomNodes.forEach(node => {
        const nodeObj = {
          ...node,
          floorName: floorName,
          buildingName: buildingName
        };
        nodes[node.id] = nodeObj;
        if (node.name) nodes[node.name] = nodeObj;
        if (node.pb_id) nodes[node.pb_id] = nodeObj;
      });
    });
  } catch (error) {
    console.warn('Supabase load error (rooms/nodes):', error);
  }
}

function getRoom(idOrName) {
  if (!idOrName) return null;
  const key = String(idOrName).trim();
  if (rooms[key]) return rooms[key];
  const lower = key.toLowerCase();
  for (const rId in rooms) {
    const r = rooms[rId];
    if (r && r.name && r.name.toLowerCase() === lower) {
      return r;
    }
  }
  return null;
}

async function loadRulesFromDB() {
  try {
    let records = [];
    let ruleNodes = [];

    let ipcLoaded = false;
    if (window.electron && typeof window.electron.invoke === 'function') {
      try {
        const rData = await window.electron.invoke('rules-fetch-data');
        if (rData && rData.success) {
          records = rData.rules || [];
          ruleNodes = rData.ruleNodes || [];
          ipcLoaded = true;
        }
      } catch (ipcErr) {
        console.warn('IPC rules-fetch-data error in loadRulesFromDB:', ipcErr);
      }
    }

    if (!ipcLoaded && sb) {
      const [rulesRes, rnRes] = await Promise.all([
        sb.from('rules').select('*').order('created', { ascending: false }),
        sb.from('rule_nodes').select('*, node:nodes(*)')
      ]);
      records = rulesRes.data || [];
      ruleNodes = rnRes.data || [];
    }
    
    rules = records.map(r => {
      const associatedNodes = ruleNodes.filter(rn => rn.rule_id === r.id);
      const nodesForRule = associatedNodes.map(rn => {
        if (rn.node && rn.node.name) {
          return rn.node.name; // Hardware ID
        }
        return rn.node_id;
      });

      const ruleObj = {
        ...r,
        id: r.id,
        pbId: r.id,
        nodes: nodesForRule,
        enabled: r.enabled !== false,
        room: r.room_id || ''
      };

      const roomObj = getRoom(ruleObj.room);
      if (roomObj) {
        ruleObj.roomName = roomObj.name;
        ruleObj.buildingName = roomObj.buildingName || 'N/A';
        ruleObj.floorName = roomObj.floorName || 'N/A';
      } else {
        ruleObj.buildingName = 'N/A';
        ruleObj.floorName = 'N/A';
      }

      if (ruleObj.type === 'battery' && ruleObj.nodes.length > 0) {
        ruleObj.node = ruleObj.nodes[0];
        if (nodes[ruleObj.node]) {
          ruleObj.nodeName = nodes[ruleObj.node].name;
          ruleObj.roomName = nodes[ruleObj.node].roomName;
          ruleObj.buildingName = nodes[ruleObj.node].buildingName || 'N/A';
          ruleObj.floorName = nodes[ruleObj.node].floorName || 'N/A';
        }
      } else if (ruleObj.type === 'temperature') {
        ruleObj.nodeNames = ruleObj.nodes.map(nodeId => {
          return nodes[nodeId] ? nodes[nodeId].name : nodeId;
        });
      }

      return ruleObj;
    });
  } catch (error) {
    console.warn('Supabase load error (rules):', error);
    rules = [];
  }
}

function onRuleTypeChange(e) {
  const type = e.target.value;
  const unitSelect = document.getElementById('ruleUnit');
  
  // Show/hide relevant sections
  document.getElementById('locationSelection').classList.toggle('hidden', !type);
  document.getElementById('roomNodesSelection').classList.toggle('hidden', type !== 'temperature');
  document.getElementById('nodeSelection').classList.toggle('hidden', type !== 'battery');
  document.getElementById('durationSection').classList.toggle('hidden', type !== 'temperature');
  document.getElementById('temperatureSourceSection').classList.toggle('hidden', type !== 'temperature');
  
  // Update condition options
  const conditionSelect = document.getElementById('ruleCondition');
  
  if (type === 'temperature') {
    conditionSelect.innerHTML = `
      <option value="">Select condition...</option>
      <option value="above">Above (>)</option>
      <option value="below">Below (<)</option>
    `;
    unitSelect.innerHTML = `
      <option value="">Select unit...</option>
      <option value="°C">Celsius (°C)</option>
      <option value="°F">Fahrenheit (°F)</option>
    `;
  } else if (type === 'battery') {
    conditionSelect.innerHTML = `
      <option value="">Select condition...</option>
      <option value="below">Below (<)</option>
      <option value="equals">Equals (==)</option>
    `;
    unitSelect.innerHTML = `
      <option value="">Select unit...</option>
      <option value="%">Percentage (%)</option>
    `;
  } else {
    conditionSelect.innerHTML = '<option value="">Select condition...</option>';
    unitSelect.innerHTML = '<option value="">Select unit...</option>';
  }
}

function onBuildingSelected() {
  const buildingId = document.getElementById('ruleBuilding').value;
  const floorSelect = document.getElementById('ruleFloor');
  const roomSelect = document.getElementById('ruleRoom');
  const roomNodeSelect = document.getElementById('ruleRoomNode');
  const nodeSelect = document.getElementById('ruleNode');
  
  floorSelect.innerHTML = '<option value="">Choose a floor...</option>';
  roomSelect.innerHTML = '<option value="">Choose a room...</option>';
  if (roomNodeSelect) roomNodeSelect.innerHTML = '<option value="">Choose node(s)...</option>';
  if (nodeSelect) nodeSelect.innerHTML = '<option value="">Choose an AC control...</option>';
  
  if (!buildingId) return;
  const seenFloorIds = new Set();
  const seenFloorNames = new Set();

  Object.values(floors).forEach(floor => {
    if (!floor || floor.building_id !== buildingId) return;
    if (seenFloorIds.has(floor.id)) return;
    const normName = (floor.name || '').trim().toLowerCase();
    if (!normName || seenFloorNames.has(normName)) return;

    seenFloorIds.add(floor.id);
    seenFloorNames.add(normName);

    const option = document.createElement('option');
    option.value = floor.id;
    option.textContent = floor.name;
    floorSelect.appendChild(option);
  });
}

function onFloorSelected() {
  const floorId = document.getElementById('ruleFloor').value;
  const roomSelect = document.getElementById('ruleRoom');
  const roomNodeSelect = document.getElementById('ruleRoomNode');
  const nodeSelect = document.getElementById('ruleNode');
  
  roomSelect.innerHTML = '<option value="">Choose a room...</option>';
  if (roomNodeSelect) roomNodeSelect.innerHTML = '<option value="">Choose node(s)...</option>';
  if (nodeSelect) nodeSelect.innerHTML = '<option value="">Choose an AC control...</option>';
  
  if (!floorId || !floors[floorId]) return;
  const seenRoomIds = new Set();

  Object.values(rooms).forEach(room => {
    if (!room?.id || room.floor_id !== floorId || !(room.name || '').trim()) return;
    if (seenRoomIds.has(room.id)) return;

    seenRoomIds.add(room.id);

    const option = document.createElement('option');
    option.value = room.id;
    option.textContent = room.name;
    roomSelect.appendChild(option);
  });
}

function onRoomSelected(e) {
  const roomId = e ? (e.target ? e.target.value : e) : document.getElementById('ruleRoom').value;
  const roomNodeSelect = document.getElementById('ruleRoomNode');
  const batteryNodeSelect = document.getElementById('ruleNode');
  
  if (roomNodeSelect) roomNodeSelect.innerHTML = '<option value="">Choose node(s)...</option>';
  if (batteryNodeSelect) batteryNodeSelect.innerHTML = '<option value="">Choose an AC control...</option>';
  
  if (!roomId) return;
  
  const room = getRoom(roomId);
  if (room && room.nodes && Array.isArray(room.nodes)) {
    const seenNodeKeys = new Set();
    room.nodes.forEach(node => {
      const nodeKey = node.id || node.name;
      if (!nodeKey || seenNodeKeys.has(nodeKey)) return;
      seenNodeKeys.add(nodeKey);

      if (roomNodeSelect) {
        const option = document.createElement('option');
        option.value = nodeKey;
        option.textContent = node.name || nodeKey;
        roomNodeSelect.appendChild(option);
      }
      if (batteryNodeSelect) {
        const option = document.createElement('option');
        option.value = nodeKey;
        option.textContent = node.name || nodeKey;
        batteryNodeSelect.appendChild(option);
      }
    });
  }
}

function updateRoomNodesSelection() {
  const roomId = document.getElementById('ruleRoom').value;
  onRoomSelected(roomId);
}

function openActiveRulesModal() {
  const modal = document.getElementById('activeRulesModal');
  if (modal) {
    modal.style.display = 'flex';
    displayRules();
  }
}

function closeActiveRulesModal() {
  const modal = document.getElementById('activeRulesModal');
  if (modal) {
    modal.style.display = 'none';
  }
}

function openRuleModal() {
  editingRuleId = null;
  document.getElementById('modalTitle').textContent = 'Add New Rule';
  document.getElementById('ruleType').value = '';
  document.getElementById('ruleBuilding').value = '';
  document.getElementById('ruleFloor').value = '';
  document.getElementById('ruleRoom').value = '';
  document.getElementById('ruleRoomNode').value = '';
  document.getElementById('ruleNode').value = '';
  document.getElementById('ruleCondition').value = '';
  document.getElementById('ruleValue').value = '';
  document.getElementById('ruleUnit').value = '';
  document.getElementById('ruleDuration').value = '5';
  document.getElementById('ruleStartDate').value = '';
  document.getElementById('ruleStartTime').value = '';
  document.getElementById('ruleEndDate').value = '';
  document.getElementById('ruleEndTime').value = '';
  document.getElementById('ruleEnabled').checked = true;
  
  // Populate building select with deduplication
  const buildingSelect = document.getElementById('ruleBuilding');
  buildingSelect.innerHTML = '<option value="">Choose a building...</option>';
  const seenBldIds = new Set();
  const seenBldNames = new Set();
  Object.values(buildings).forEach(bld => {
    if (!bld || seenBldIds.has(bld.id)) return;
    const normName = (bld.name || '').trim().toLowerCase();
    if (!normName || seenBldNames.has(normName)) return;

    seenBldIds.add(bld.id);
    seenBldNames.add(normName);

    const option = document.createElement('option');
    option.value = bld.id;
    option.textContent = bld.name;
    buildingSelect.appendChild(option);
  });

  document.getElementById('ruleFloor').innerHTML = '<option value="">Choose a floor...</option>';
  document.getElementById('ruleRoom').innerHTML = '<option value="">Choose a room...</option>';
  const roomNodeSelect = document.getElementById('ruleRoomNode');
  if (roomNodeSelect) roomNodeSelect.innerHTML = '<option value="">Choose node(s)...</option>';
  const nodeSelect = document.getElementById('ruleNode');
  if (nodeSelect) nodeSelect.innerHTML = '<option value="">Choose an AC control...</option>';
  
  document.getElementById('locationSelection').classList.add('hidden');
  document.getElementById('roomNodesSelection').classList.add('hidden');
  document.getElementById('nodeSelection').classList.add('hidden');
  document.getElementById('durationSection').classList.add('hidden');
  document.getElementById('temperatureSourceSection').classList.add('hidden');

  document.getElementById('ruleModal').style.display = 'flex';
}

function closeRuleModal() {
  document.getElementById('ruleModal').style.display = 'none';
  editingRuleId = null;
  document.getElementById('modalTitle').textContent = 'Add New Rule';
  document.getElementById('ruleType').value = '';
  document.getElementById('ruleBuilding').value = '';
  document.getElementById('ruleFloor').value = '';
  document.getElementById('ruleRoom').value = '';
  document.getElementById('ruleRoomNode').value = '';
  document.getElementById('ruleNode').value = '';
  document.getElementById('ruleCondition').value = '';
  document.getElementById('ruleValue').value = '';
  document.getElementById('ruleUnit').value = '';
  document.getElementById('ruleDuration').value = '5';
  document.getElementById('ruleStartDate').value = '';
  document.getElementById('ruleStartTime').value = '';
  document.getElementById('ruleEndDate').value = '';
  document.getElementById('ruleEndTime').value = '';
  document.getElementById('ruleEnabled').checked = true;
}

async function saveRule() {
  if (ruleSavePending) return;
  const type = document.getElementById('ruleType').value;
  const temperatureSource = type === 'temperature' ? 'ir_setpoint' : 'measured';
  const condition = document.getElementById('ruleCondition').value;
  const value = parseFloat(document.getElementById('ruleValue').value);
  const unit = document.getElementById('ruleUnit').value;
  const enabled = document.getElementById('ruleEnabled').checked;
  const durationInput = document.getElementById('ruleDuration');
  const durationText = durationInput.value.trim();
  const duration = type === 'temperature' ? Number(durationText) : 5;
  const startDate = document.getElementById('ruleStartDate').value || null;
  const startTime = document.getElementById('ruleStartTime').value || null;
  const endDate = document.getElementById('ruleEndDate').value || null;
  const endTime = document.getElementById('ruleEndTime').value || null;

  if (!type) {
    showNotification('⚠️ Please select a rule type');
    return;
  }
  if (!condition) {
    showNotification('⚠️ Please select a condition');
    return;
  }
  if (isNaN(value)) {
    showNotification('⚠️ Please enter a valid threshold value');
    return;
  }
  if (type === 'temperature' && (durationText === '' || !Number.isSafeInteger(duration) || duration < 0)) {
    showNotification('⚠️ Please enter a duration of zero or more whole minutes');
    durationInput.focus();
    return;
  }

  const buildingId = document.getElementById('ruleBuilding').value;
  const floorId = document.getElementById('ruleFloor').value;
  const rawRoomId = document.getElementById('ruleRoom').value;
  const canonicalRoom = getRoom(rawRoomId);
  const roomId = canonicalRoom ? canonicalRoom.id : rawRoomId;

  let selectedNodes = [];
  let singleNode = '';

  if (type === 'temperature') {
    if (!roomId) {
      showNotification('⚠️ Please select a room');
      return;
    }
    const nodeSelect = document.getElementById('ruleRoomNode');
    if (nodeSelect) {
      selectedNodes = Array.from(nodeSelect.selectedOptions).map(opt => opt.value).filter(Boolean);
    }
    // If no specific nodes highlighted in multi-select, default to all controls in the room
    if (selectedNodes.length === 0 && canonicalRoom && Array.isArray(canonicalRoom.nodes)) {
      selectedNodes = canonicalRoom.nodes.map(n => n.id || n.name).filter(Boolean);
    }
  } else if (type === 'battery') {
    singleNode = document.getElementById('ruleNode').value;
    if (!singleNode) {
      showNotification('⚠️ Please select an AC control');
      return;
    }
    selectedNodes = [singleNode];
  }

  const currentEditingId = editingRuleId;
  const ruleData = {
    id: currentEditingId || ('rul_' + Date.now()),
    type,
    temperature_source: temperatureSource,
    condition,
    value,
    unit,
    duration,
    enabled,
    startDate,
    startTime,
    endDate,
    endTime,
    room: roomId,
    nodes: selectedNodes,
    node: singleNode
  };

  ruleSavePending = true;
  try {
    const dbData = {
      type: ruleData.type,
      condition: ruleData.condition,
      value: ruleData.value,
      unit: ruleData.unit,
      duration: ruleData.duration,
      enabled: ruleData.enabled,
      start_date: ruleData.startDate,
      start_time: ruleData.startTime,
      end_date: ruleData.endDate,
      end_time: ruleData.endTime,
      room_id: ruleData.room || null
    };
    if (ruleData.type === 'temperature') {
      dbData.temperature_source = ruleData.temperature_source;
    }
    delete dbData.startDate;
    delete dbData.startTime;
    delete dbData.endDate;
    delete dbData.endTime;
    
    // Clean up memory-only fields
    delete dbData.room;
    delete dbData.roomName;
    delete dbData.nodes;
    delete dbData.nodeNames;
    delete dbData.node;
    delete dbData.nodeName;
    delete dbData.buildingName;
    delete dbData.floorName;
    
    dbData.room_id = ruleData.room || null;

    let ruleId = null;
    let targetNodes = [];
    if (ruleData.type === 'temperature' && ruleData.nodes) {
      targetNodes = ruleData.nodes;
    } else if (ruleData.type === 'battery' && ruleData.node) {
      targetNodes = [ruleData.node];
    }
    const targetNodeDbIds = targetNodes.map(hwId => nodes[hwId]?.pb_id || hwId).filter(Boolean);

    const ruleToEdit = currentEditingId ? rules.find(r => r.id === currentEditingId) : null;
    const targetId = ruleToEdit?.pbId || ruleToEdit?.id || currentEditingId;

    const persistence = window.EcoTrackRulePersistence;
    if (!persistence) throw new Error('Reload this page before saving rule changes.');
    if (window.electron && typeof window.electron.invoke === 'function') {
        const res = await window.electron.invoke('rule-save', {
          rule: dbData,
          targetNodes: targetNodeDbIds,
          isEdit: Boolean(currentEditingId),
          editId: targetId
        });
        if (!res?.success) throw new Error(res?.error || 'Rule could not be saved.');
        const receipt = persistence.assertSave({rule_id:res.ruleId,target_nodes:res.targetNodes}, currentEditingId ? targetId : null, targetNodeDbIds);
        ruleId = receipt.rule_id;
    } else {
      const receipt = await persistence.save(window.supabaseClient || window.sb, dbData, targetNodeDbIds, currentEditingId ? targetId : null);
      ruleId = receipt.rule_id;
    }
    ruleData.id = ruleId;
    ruleData.pbId = ruleId;

    const roomObj = getRoom(ruleData.room);
    if (roomObj) {
      ruleData.roomName = roomObj.name;
      ruleData.buildingName = roomObj.buildingName || 'N/A';
      ruleData.floorName = roomObj.floorName || 'N/A';
    } else {
      ruleData.buildingName = 'N/A';
      ruleData.floorName = 'N/A';
    }

    if (ruleData.type === 'temperature' && Array.isArray(ruleData.nodes)) {
      ruleData.nodeNames = ruleData.nodes.map(nId => nodes[nId]?.name || nId);
    } else if (ruleData.type === 'battery' && ruleData.node) {
      ruleData.nodeName = nodes[ruleData.node]?.name || ruleData.node;
    }

    if (currentEditingId) {
      const index = rules.findIndex(r => r.id === currentEditingId);
      if (index !== -1) {
        rules[index] = ruleData;
      }
      showNotification('✓ Rule updated successfully');
    } else {
      rules.push(ruleData);
      showNotification('✓ Rule added successfully');
    }
    
    closeRuleModal();
    window.EcoDataBus?.invalidate('rules:data');
    window.dispatchEvent(new CustomEvent('rules:updated', { detail: { ruleId, enabled: ruleData.enabled } }));
    if (typeof window.invalidateRulesCache === 'function') {
      window.invalidateRulesCache();
    }
    displayRules();
    initRuleComplianceBenchmarking();
    
    // Immediately evaluate rule if enabled
    if (ruleData.enabled) {
      syncTriggeredNotifications(true, true);
    }
  } catch (error) {
    console.error('Failed to save rule to Supabase:', error);
    showNotification('⚠️ Rule was not saved: ' + error.message);
  } finally { ruleSavePending = false; }
}

function editRule(ruleId) {
  const rule = rules.find(r => r.id === ruleId);
  if (!rule) return;
  
  editingRuleId = ruleId;
  document.getElementById('modalTitle').textContent = 'Edit Rule';
  
  onRuleTypeChange({ target: { value: rule.type } });
  document.getElementById('ruleType').value = rule.type;
  document.getElementById('ruleCondition').value = rule.condition;
  document.getElementById('ruleValue').value = rule.value;
  document.getElementById('ruleUnit').value = rule.unit || '';
  document.getElementById('ruleDuration').value = rule.duration ?? 5;
  document.getElementById('ruleStartDate').value = rule.startDate || '';
  document.getElementById('ruleStartTime').value = rule.startTime || '';
  document.getElementById('ruleEndDate').value = rule.endDate || '';
  document.getElementById('ruleEndTime').value = rule.endTime || '';
  document.getElementById('ruleEnabled').checked = rule.enabled !== false;
  
  if (rule.type === 'temperature') {
    document.getElementById('locationSelection').classList.remove('hidden');
    document.getElementById('roomNodesSelection').classList.remove('hidden');
    document.getElementById('nodeSelection').classList.add('hidden');
    
    const roomData = getRoom(rule.room);
    if (roomData) {
      const buildingSelect = document.getElementById('ruleBuilding');
      buildingSelect.innerHTML = '<option value="">Choose a building...</option>';
      const seenBldIds = new Set();
      const seenBldNames = new Set();
      Object.values(buildings).forEach(b => {
        if (!b || seenBldIds.has(b.id)) return;
        const normName = (b.name || '').trim().toLowerCase();
        if (!normName || seenBldNames.has(normName)) return;
        seenBldIds.add(b.id);
        seenBldNames.add(normName);
        const option = document.createElement('option');
        option.value = b.id;
        option.textContent = b.name;
        buildingSelect.appendChild(option);
      });
      const buildingId = roomData.building_id || '';
      buildingSelect.value = buildingId;
      
      if (buildingId) {
        onBuildingSelected();
        const floorId = roomData.floor_id || '';
        document.getElementById('ruleFloor').value = floorId;
        
        if (floorId) {
          onFloorSelected();
          document.getElementById('ruleRoom').value = roomData.id;
          onRoomSelected(roomData.id);
        }
      }
    } else {
      document.getElementById('ruleRoom').value = rule.room || '';
      updateRoomNodesSelection();
    }
    
    setTimeout(() => {
      const ruleNodeSelect = document.getElementById('ruleRoomNode');
      if (ruleNodeSelect) {
        Array.from(ruleNodeSelect.options).forEach(option => {
          option.selected = rule.nodes && rule.nodes.includes(option.value);
        });
      }
    }, 10);
  } else if (rule.type === 'battery') {
    document.getElementById('nodeSelection').classList.remove('hidden');
    document.getElementById('locationSelection').classList.remove('hidden');
    document.getElementById('roomNodesSelection').classList.add('hidden');
    
    const nodeData = rule.node ? nodes[rule.node] : null;
    const roomData = nodeData && nodeData.room ? getRoom(nodeData.room) : getRoom(rule.room);
    if (roomData) {
      const buildingSelect = document.getElementById('ruleBuilding');
      buildingSelect.innerHTML = '<option value="">Choose a building...</option>';
      const seenBldIds = new Set();
      const seenBldNames = new Set();
      Object.values(buildings).forEach(b => {
        if (!b || seenBldIds.has(b.id)) return;
        const normName = (b.name || '').trim().toLowerCase();
        if (!normName || seenBldNames.has(normName)) return;
        seenBldIds.add(b.id);
        seenBldNames.add(normName);
        const option = document.createElement('option');
        option.value = b.id;
        option.textContent = b.name;
        buildingSelect.appendChild(option);
      });
      const buildingId = roomData.building_id || '';
      buildingSelect.value = buildingId;
      
      if (buildingId) {
        onBuildingSelected();
        const floorId = roomData.floor_id || '';
        document.getElementById('ruleFloor').value = floorId;
        
        if (floorId) {
          onFloorSelected();
          document.getElementById('ruleRoom').value = roomData.id;
          onRoomSelected(roomData.id);
        }
      }
    }
    
    setTimeout(() => {
      document.getElementById('ruleNode').value = rule.node || '';
    }, 10);
  }
  
  document.getElementById('ruleModal').style.display = 'flex';
}

function deleteRule(ruleId) {
  pendingDeleteRuleId = ruleId;
  pendingDeleteAllRules = false;
  setDeleteModalText('Confirm Deletion', 'Are you sure you want to delete this rule? This action cannot be undone.', 'Delete Rule');
  showDeleteConfirmModal();
}

function requestClearAllRules() {
  if (!rules.length) {
    showNotification('⚠️ No rules to clear');
    return;
  }
  pendingDeleteAllRules = true;
  pendingDeleteRuleId = null;
  setDeleteModalText('Clear All Rules', 'Are you sure you want to clear all active rules? This action cannot be undone.', 'Clear All');
  showDeleteConfirmModal();
}

function setDeleteModalText(title, message, confirmText) {
  const titleEl = document.querySelector('#confirmDeleteModal h3');
  const messageEl = document.getElementById('deleteConfirmMessage');
  const confirmBtn = document.getElementById('confirmDeleteBtn');
  if (titleEl) titleEl.textContent = title;
  if (messageEl) messageEl.textContent = message;
  if (confirmBtn) confirmBtn.textContent = confirmText;
}

function showDeleteConfirmModal() {
  const modal = document.getElementById('confirmDeleteModal');
  if (modal) {
    modal.classList.remove('hidden');
    modal.style.display = 'flex';
    modal.style.zIndex = '99999';
    setTimeout(() => {
      modal.classList.add('opacity-100');
    }, 10);
  }
}

function hideDeleteConfirmModal() {
  const modal = document.getElementById('confirmDeleteModal');
  if (modal) {
    modal.classList.add('hidden');
    modal.classList.remove('opacity-100');
    modal.style.display = 'none';
  }
}

async function confirmDelete() {
  if (pendingDeleteAllRules) {
    const ids = rules.map(r => r.pbId || r.id).filter(Boolean);

    // Optimistically wipe rules array and update UI immediately
    rules = [];
    displayRules();
    initRuleComplianceBenchmarking();
    hideDeleteConfirmModal();
    pendingDeleteAllRules = false;

    // Delete in DB across IPC / Supabase
    let deletedSuccess = false;
    if (window.electron && typeof window.electron.invoke === 'function' && ids.length) {
      try {
        const res = await window.electron.invoke('rule-delete', ids);
        if (res && res.success) deletedSuccess = true;
      } catch (ipcErr) {
        console.warn('IPC rule-delete error, fallback to sb:', ipcErr);
      }
    }

    if (!deletedSuccess && sb && ids.length) {
      try {
        await sb.from('rule_nodes').delete().in('rule_id', ids);
        await sb.from('rules').delete().in('id', ids);
        deletedSuccess = true;
      } catch (e) {
        console.warn('Failed to clear rules from Supabase:', e);
      }
    }

    // Clean tracking cache
    if (window.violationTracking) {
      window.violationTracking = {};
    }
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && (k.startsWith('ecoTrack_violation_start_') || k.startsWith('ecoTrack_alert_triggered_'))) {
          localStorage.removeItem(k);
        }
      }
    } catch (_) {}

    window.EcoDataBus?.invalidate('rules:data');
    window.dispatchEvent(new CustomEvent('rules:updated'));
    if (typeof window.invalidateRulesCache === 'function') {
      window.invalidateRulesCache();
    }

    showNotification('✓ All rules cleared successfully');
    return;
  }

  if (pendingDeleteRuleId) {
    const target = rules.find(r => r.id === pendingDeleteRuleId);
    const targetId = target?.pbId || target?.id || pendingDeleteRuleId;
    const ruleType = target?.type || 'Rule';

    // Optimistically remove from array and update UI immediately
    rules = rules.filter(r => r.id !== pendingDeleteRuleId && r.pbId !== pendingDeleteRuleId);
    displayRules();
    initRuleComplianceBenchmarking();
    hideDeleteConfirmModal();

    let deletedSuccess = false;
    if (window.electron && typeof window.electron.invoke === 'function' && targetId) {
      try {
        const res = await window.electron.invoke('rule-delete', [targetId]);
        if (res && res.success) deletedSuccess = true;
      } catch (ipcErr) {
        console.warn('IPC rule-delete error, fallback to sb:', ipcErr);
      }
    }

    if (!deletedSuccess && sb && targetId) {
      try {
        await sb.from('rule_nodes').delete().eq('rule_id', targetId);
        await sb.from('rules').delete().eq('id', targetId);
        deletedSuccess = true;
      } catch (err) {
        console.warn('Failed to delete rule from Supabase:', err);
      }
    }

    // Clean tracking cache
    if (window.violationTracking) {
      Object.keys(window.violationTracking).forEach(k => {
        if (k.startsWith(`${pendingDeleteRuleId}_`) || (targetId && k.startsWith(`${targetId}_`))) {
          delete window.violationTracking[k];
        }
      });
    }
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && (k.includes(pendingDeleteRuleId) || (targetId && k.includes(targetId)))) {
          localStorage.removeItem(k);
        }
      }
    } catch (_) {}

    pendingDeleteRuleId = null;
    window.EcoDataBus?.invalidate('rules:data');
    window.dispatchEvent(new CustomEvent('rules:updated'));
    if (typeof window.invalidateRulesCache === 'function') {
      window.invalidateRulesCache();
    }
    showNotification(`✓ ${ruleType} rule deleted`);
    return;
  }
  
  hideDeleteConfirmModal();
}

async function deactivateAllRules() {
  if (!rules.length) {
    showNotification('⚠️ No rules to deactivate');
    return;
  }

  const ids = rules.map(r => r.pbId || r.id).filter(Boolean);
  if (ids.some(id => ruleTogglePending.has(id))) return;
  ids.forEach(id => ruleTogglePending.add(id));
  try { await persistRuleEnabled(ids, false); }
  catch (error) { showNotification('⚠️ Rules were not deactivated: ' + error.message); return; }
  finally { ids.forEach(id => ruleTogglePending.delete(id)); }
  rules.forEach(r => { if (ids.includes(r.pbId || r.id)) r.enabled = false; });
  displayRules();
  initRuleComplianceBenchmarking();

  // Clear violation tracking & localStorage timers
  if (window.violationTracking) {
    window.violationTracking = {};
  }
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && (k.startsWith('ecoTrack_violation_start_') || k.startsWith('ecoTrack_alert_triggered_'))) {
        localStorage.removeItem(k);
      }
    }
  } catch (_) {}

  // Invalidate caches and broadcast update
  window.EcoDataBus?.invalidate('rules:data');
  window.dispatchEvent(new CustomEvent('rules:updated'));
  if (typeof window.invalidateRulesCache === 'function') {
    window.invalidateRulesCache();
  }

  showNotification('⚠️ All rules deactivated — monitoring paused');
}

function cancelDelete() {
  pendingDeleteRuleId = null;
  pendingDeleteAllRules = false;
  hideDeleteConfirmModal();
}

function showClearViolationHistoryModal() {
  const modal = document.getElementById('confirmClearViolationHistoryModal');
  if (modal) {
    modal.classList.remove('hidden');
    modal.style.display = 'flex';
    modal.style.zIndex = '99999';
    setTimeout(() => {
      modal.classList.add('opacity-100');
    }, 10);
  }
}

function hideClearViolationHistoryModal() {
  const modal = document.getElementById('confirmClearViolationHistoryModal');
  if (modal) {
    modal.classList.add('hidden');
    modal.classList.remove('opacity-100');
    modal.style.display = 'none';
  }
}

async function executeClearViolationHistory() {
  hideClearViolationHistoryModal();

  try {
    // 1. Clear local audit storage
    if (typeof clearStoredViolationAuditHistory === 'function') {
      clearStoredViolationAuditHistory();
    } else {
      try {
        (window.EcoTrackAccountStorage || localStorage).removeItem('ecoTrack_violation_audit_history');
        (window.EcoTrackAccountStorage || localStorage).removeItem('ecoTrack_violationAuditHistory');
      } catch (_) {}
    }

    // 2. Clear violation tracking in memory & localStorage
    if (window.violationTracking) {
      window.violationTracking = {};
    }
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && (k.startsWith('ecoTrack_violation_start_') || k.startsWith('ecoTrack_alert_triggered_'))) {
          localStorage.removeItem(k);
        }
      }
    } catch (_) {}

    // 3. Mark cleaned flag
    try {
      (window.EcoTrackAccountStorage || localStorage).setItem('ecoTrack_violationHistoryCleaned_v1', 'true');
    } catch (_) {}

    // 4. Delete violation notifications from Supabase if any exist
    if (window.electron && typeof window.electron.invoke === 'function') {
      try {
        const notifRes = await window.electron.invoke('notifications-fetch-all');
        if (notifRes && notifRes.success && Array.isArray(notifRes.data)) {
          const violationIds = notifRes.data
            .filter(n => n.type !== 'controller_installation' && n.triggered !== false && !isRoutineScheduleNotification(n))
            .map(n => n.id)
            .filter(Boolean);
          if (violationIds.length > 0) {
            await window.electron.invoke('notifications-delete', violationIds);
          }
        }
      } catch (ipcErr) {
        console.warn('IPC notification delete error:', ipcErr);
      }
    } else if (sb) {
      try {
        const { data: nData } = await sb.from('notifications').select('id, content, message, triggered, type');
        if (Array.isArray(nData) && nData.length > 0) {
          const violationIds = nData
            .filter(n => n.type !== 'controller_installation' && n.triggered !== false && !isRoutineScheduleNotification(n))
            .map(n => n.id)
            .filter(Boolean);
          if (violationIds.length > 0) {
            await sb.from('notifications').delete().in('id', violationIds);
          }
        }
      } catch (err) {
        console.warn('Supabase notification delete error:', err);
      }
    }

    // 5. Clear in-memory violation collections
    currentViolationHistory = [];
    violationHistoryCurrentPage = 1;
    renderViolationHistoryTable();

    // 8. Re-evaluate chart & benchmarking
    await initRuleComplianceBenchmarking();

    // 9. Invalidate caches and broadcast update
    window.EcoDataBus?.invalidate('notifications');
    window.EcoDataBus?.invalidate('notifications:data');
    window.EcoDataBus?.invalidate('rules:data');
    window.dispatchEvent(new CustomEvent('rules:updated'));

    showNotification('✓ Violation history erased successfully');
  } catch (err) {
    console.error('Error clearing violation history:', err);
    showNotification('⚠️ Failed to erase violation history');
  }
}

async function deleteSingleViolationRecord(eventId) {
  if (!eventId) return;

  const item = currentViolationHistory.find(e => String(e.id) === String(eventId));
  if (!item) return;

  const rawId = item.rawId || item.rawNotif?.id || item.id;

  // 1. Remove from localStorage audit store
  if (typeof removeViolationFromAuditHistory === 'function') {
    removeViolationFromAuditHistory(rawId);
    removeViolationFromAuditHistory(item.id);
  } else {
    try {
      const raw = (window.EcoTrackAccountStorage || localStorage).getItem('ecoTrack_violation_audit_history') || (window.EcoTrackAccountStorage || localStorage).getItem('ecoTrack_violationAuditHistory');
      if (raw) {
        const hist = JSON.parse(raw);
        const filtered = hist.filter(h => String(h.id) !== String(rawId) && String(h.id) !== String(item.id));
        (window.EcoTrackAccountStorage || localStorage).setItem('ecoTrack_violation_audit_history', JSON.stringify(filtered));
        (window.EcoTrackAccountStorage || localStorage).setItem('ecoTrack_violationAuditHistory', JSON.stringify(filtered));
      }
    } catch (_) {}
  }

  // 2. Remove from Supabase if real DB record
  if (rawId && !String(rawId).startsWith('active-') && !String(rawId).startsWith('evt-') && !String(rawId).startsWith('v_hist_')) {
    if (window.electron && typeof window.electron.invoke === 'function') {
      try {
        await window.electron.invoke('notifications-delete', [rawId]);
      } catch (ipcErr) {
        console.warn('IPC notification delete error:', ipcErr);
      }
    } else if (sb) {
      try {
        await sb.from('notifications').delete().eq('id', rawId);
      } catch (err) {
        console.warn('Supabase notification delete error:', err);
      }
    }
  }

  // 3. Remove from memory
  currentViolationHistory = currentViolationHistory.filter(e => String(e.id) !== String(eventId));

  // 4. Close modal and re-render
  closeViolationDetailModal();
  renderViolationHistoryTable();

  // 5. Invalidate caches and refresh benchmarking
  window.EcoDataBus?.invalidate('notifications');
  window.EcoDataBus?.invalidate('rules:data');
  window.dispatchEvent(new CustomEvent('rules:updated'));
  await initRuleComplianceBenchmarking();

  showNotification('✓ Violation record deleted');
}

async function toggleRuleEnabled(ruleId) {
  const rule = rules.find(r => r.id === ruleId || r.pbId === ruleId);
  if (!rule) return;

  const isCurrentlyActive = rule.enabled !== false && rule.enabled !== 'false' && rule.enabled !== 0 && rule.enabled !== '0';
  const newEnabled = !isCurrentlyActive;
  const targetId = rule.pbId || rule.id;
  if (ruleTogglePending.has(targetId)) return;
  ruleTogglePending.add(targetId);
  try { await persistRuleEnabled([targetId], newEnabled); }
  catch (error) { showNotification('⚠️ Rule status was not changed: ' + error.message); return; }
  finally { ruleTogglePending.delete(targetId); }
  const currentRule = rules.find(item => item.id === ruleId || item.pbId === targetId);
  if (currentRule) currentRule.enabled = newEnabled;
  displayRules();

  // Clean tracking cache and localStorage if disabled
  if (!newEnabled) {
    if (window.violationTracking) {
      Object.keys(window.violationTracking).forEach(k => {
        if (k.startsWith(`${rule.id}_`) || (targetId && k.startsWith(`${targetId}_`))) {
          delete window.violationTracking[k];
        }
      });
    }
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && (k.includes(rule.id) || (targetId && k.includes(targetId)))) {
          localStorage.removeItem(k);
        }
      }
    } catch (_) {}
  }

  // Invalidate query caches and notify global notifications engine
  window.EcoDataBus?.invalidate('rules:data');
  window.dispatchEvent(new CustomEvent('rules:updated', { detail: { ruleId, enabled: newEnabled } }));
  if (typeof window.invalidateRulesCache === 'function') {
    window.invalidateRulesCache();
  }

  // Refresh compliance benchmarks
  initRuleComplianceBenchmarking();

  if (newEnabled) {
    syncTriggeredNotifications(true, true);
    showNotification(`✓ Rule "${rule.type}" enabled — monitoring active`);
  } else {
    showNotification(`⚠️ Rule "${rule.type}" disabled — monitoring paused`);
  }
}

function displayRules() {
  const totalCountEl = document.getElementById('totalRulesCount');
  if (totalCountEl) totalCountEl.textContent = rules.length;

  const tbody = document.getElementById('rulesTableBody');
  if (!tbody) return;
  
  // Filter rules
  const isRuleDisabled = (r) => r.enabled === false || r.enabled === 'false' || r.enabled === 0 || r.enabled === '0';
  let filteredRules = rules;
  if (currentFilter === 'all') {
    filteredRules = rules;
  } else if (currentFilter === 'disabled') {
    filteredRules = rules.filter(isRuleDisabled);
  } else {
    filteredRules = rules.filter(r => r.type === currentFilter);
  }

  const totalRules = filteredRules.length;
  const totalPages = Math.max(1, Math.ceil(totalRules / RULES_PAGE_SIZE));
  if (rulesCurrentPage > totalPages) rulesCurrentPage = totalPages;
  if (rulesCurrentPage < 1) rulesCurrentPage = 1;

  const startIndex = (rulesCurrentPage - 1) * RULES_PAGE_SIZE;
  const endIndex = Math.min(startIndex + RULES_PAGE_SIZE, totalRules);
  const pageRules = filteredRules.slice(startIndex, endIndex);

  const pageInfo = document.getElementById('rulesPageInfo');
  const prevBtn = document.getElementById('rulesPrevPageBtn');
  const nextBtn = document.getElementById('rulesNextPageBtn');
  const pagesContainer = document.getElementById('rulesPaginationPages');

  if (pageInfo) {
    pageInfo.parentElement.style.display = totalPages > 1 ? '' : 'none';
    pageInfo.textContent = totalRules === 0
      ? 'No rules'
      : `Showing ${startIndex + 1} to ${endIndex} of ${totalRules} rules (Page ${rulesCurrentPage} of ${totalPages})`;
  }
  if (prevBtn) prevBtn.disabled = rulesCurrentPage <= 1;
  if (nextBtn) nextBtn.disabled = rulesCurrentPage >= totalPages;

  if (pagesContainer) {
    let pagesHtml = '';
    const maxButtons = 5;
    let startPage = Math.max(1, rulesCurrentPage - Math.floor(maxButtons / 2));
    let endPage = Math.min(totalPages, startPage + maxButtons - 1);
    if (endPage - startPage + 1 < maxButtons) {
      startPage = Math.max(1, endPage - maxButtons + 1);
    }
    if (startPage > 1) {
      pagesHtml += `<button type="button" class="rule-page-btn px-2.5 py-1 text-xs font-bold rounded-lg border border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer" data-page="1">1</button>`;
      if (startPage > 2) pagesHtml += `<span class="px-1 text-gray-400">...</span>`;
    }
    for (let p = startPage; p <= endPage; p++) {
      const isActive = p === rulesCurrentPage;
      pagesHtml += `
        <button type="button" class="rule-page-btn px-2.5 py-1 text-xs font-bold rounded-lg border transition-all cursor-pointer ${isActive ? 'bg-[#10b981] text-white border-[#10b981] shadow-xs' : 'border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-slate-800'}" data-page="${p}">${p}</button>
      `;
    }
    if (endPage < totalPages) {
      if (endPage < totalPages - 1) pagesHtml += `<span class="px-1 text-gray-400">...</span>`;
      pagesHtml += `<button type="button" class="rule-page-btn px-2.5 py-1 text-xs font-bold rounded-lg border border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer" data-page="${totalPages}">${totalPages}</button>`;
    }
    pagesContainer.innerHTML = pagesHtml;
    pagesContainer.querySelectorAll('.rule-page-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        rulesCurrentPage = parseInt(btn.dataset.page);
        displayRules();
      });
    });
  }
  
  if (filteredRules.length === 0) {
    const isZeroTotal = rules.length === 0;
    tbody.innerHTML = `
      <tr class="text-center">
        <td colspan="11" class="px-4 py-16 text-center">
          <div class="flex flex-col items-center justify-center max-w-sm mx-auto">
            <div class="w-14 h-14 rounded-2xl bg-teal-500/10 dark:bg-teal-500/15 text-teal-600 dark:text-teal-400 border border-teal-500/30 flex items-center justify-center mb-3 shadow-xs">
              <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.8">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
                <circle cx="12" cy="11" r="3"/>
              </svg>
            </div>
            <h4 class="font-bold text-sm text-slate-800 dark:text-white mb-1">
              ${isZeroTotal ? 'No Automation Rules Configured' : 'No Rules Match Selected Filters'}
            </h4>
            <p class="text-xs text-slate-500 dark:text-gray-400 mb-4 leading-relaxed">
              ${isZeroTotal ? 'Create automated compliance policies such as high-temperature thresholds, auto-shutdowns, and battery level alerts.' : 'Adjust search filters or reset to display all facility rules.'}
            </p>
            ${isZeroTotal ? `
              <button type="button" onclick="openRuleModal()" class="eco-primary-action px-4 py-2 rounded-xl bg-gradient-to-r from-teal-500 to-emerald-500 hover:from-teal-400 hover:to-emerald-400 text-slate-950 font-bold text-xs shadow-md inline-flex items-center gap-1.5 transition-all cursor-pointer">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                Create Automation Rule
              </button>
            ` : `
              <button type="button" onclick="const searchIn = document.getElementById('ruleSearchInput'); if (searchIn) searchIn.value=''; if (typeof filterRules === 'function') filterRules();" class="px-4 py-2 rounded-xl bg-teal-500/15 hover:bg-teal-500/25 text-teal-600 dark:text-teal-400 border border-teal-500/30 text-xs font-bold transition-all cursor-pointer">
                Clear Filters
              </button>
            `}
          </div>
        </td>
      </tr>
    `;
    return;
  }
  
  tbody.innerHTML = '';
  pageRules.forEach((rule, idx) => {
    const index = startIndex + idx;
    const row = document.createElement('tr');
    row.className = 'rule-table-row text-sm';
    
    const typeLabel = rule.type === 'temperature' ? (rule.temperature_source === 'ir_setpoint' ? 'IR Setpoint' : 'Temperature') : 'Battery';
    let roomLabel = '';
    let nodeLabel = '';
    
    if (rule.type === 'temperature') {
      let friendlyNodeNames = '';
      if (Array.isArray(rule.nodeNames) && rule.nodeNames.length) {
        const cleanNames = rule.nodeNames.filter(n => !n.startsWith('nd_'));
        friendlyNodeNames = cleanNames.length ? cleanNames.join(', ') : rule.nodeNames.join(', ');
      } else if (rule.nodes && Array.isArray(rule.nodes)) {
        const cleanNames = rule.nodes.filter(n => !n.startsWith('nd_'));
        friendlyNodeNames = cleanNames.length ? cleanNames.join(', ') : rule.nodes.join(', ');
      }
      
      let friendlyRoomName = 'Unknown Room';
      if (rule.room && typeof rooms !== 'undefined' && rooms[rule.room]) {
        friendlyRoomName = rooms[rule.room].name;
      } else if (rule.roomName && typeof rooms !== 'undefined') {
        if (rooms[rule.roomName]) {
          friendlyRoomName = rooms[rule.roomName].name;
        } else if (!rule.roomName.startsWith('rm_')) {
          friendlyRoomName = rule.roomName;
        }
      }

      roomLabel = friendlyRoomName;
      nodeLabel = friendlyNodeNames || 'All ACs';
    } else {
      let friendlyRoomName = 'Unknown Room';
      if (rule.room && typeof rooms !== 'undefined' && rooms[rule.room]) {
        friendlyRoomName = rooms[rule.room].name;
      } else if (rule.roomName && typeof rooms !== 'undefined') {
        if (rooms[rule.roomName]) {
          friendlyRoomName = rooms[rule.roomName].name;
        } else if (!rule.roomName.startsWith('rm_')) {
          friendlyRoomName = rule.roomName;
        }
      }
      
      let friendlyNodeName = 'Unknown Control';
      if (rule.nodeName && !rule.nodeName.startsWith('nd_')) {
        friendlyNodeName = rule.nodeName;
      }

      roomLabel = friendlyRoomName;
      nodeLabel = friendlyNodeName;
    }
    
    const conditionText = {
      'above': 'Above (>)',
      'below': 'Below (<)',
      'equals': 'Equals (==)'
    }[rule.condition] || rule.condition;
    
    const isRuleActive = rule.enabled !== false && rule.enabled !== 'false' && rule.enabled !== 0 && rule.enabled !== '0';
    
    const statusBadge = `
      <button type="button" class="ruleStatusToggleBtn rule-status-toggle" aria-pressed="${isRuleActive}" aria-label="${typeLabel} rule ${index + 1} enabled" title="Click to ${isRuleActive ? 'disable' : 'enable'} this rule" data-id="${rule.id}">
        <span class="rule-status-dot" aria-hidden="true"></span>
        <span>${isRuleActive ? 'Active' : 'Disabled'}</span>
      </button>
    `;
    
    let conditionPill = '';
    if (rule.condition === 'above') {
      conditionPill = '<span class="px-2.5 py-0.5 bg-emerald-50 dark:bg-emerald-950/40 text-[#10b981] dark:text-emerald-400 rounded-md text-xs font-bold border border-emerald-200 dark:border-emerald-800/30">Above</span>';
    } else if (rule.condition === 'below') {
      conditionPill = '<span class="px-2.5 py-0.5 bg-blue-50 dark:bg-blue-950/40 text-blue-600 dark:text-blue-400 rounded-md text-xs font-bold border border-blue-200 dark:border-blue-800/30">Below</span>';
    } else {
      conditionPill = `<span class="px-2.5 py-0.5 bg-gray-50 dark:bg-slate-800 text-gray-600 dark:text-gray-300 rounded-md text-xs font-bold border border-gray-200 dark:border-white/10">${conditionText}</span>`;
    }

    let buildingLabel = rule.buildingName || 'N/A';
    let floorLabel = rule.floorName || 'N/A';
    if (rule.room && rooms[rule.room]) {
      buildingLabel = rooms[rule.room].buildingName || buildingLabel;
      floorLabel = rooms[rule.room].floorName || floorLabel;
    }

    row.innerHTML = `
      <td class="px-5 py-4 align-middle text-center font-bold text-gray-400 text-xs">${index + 1}</td>
      <td class="px-5 py-4 align-middle">
        <div class="flex items-center gap-3">
          <div class="rule-type-icon" aria-hidden="true">
            ${rule.type === 'temperature' ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 14.76V3.5a2.5 2.5 0 0 0-5 0v11.26a4.5 4.5 0 1 0 5 0z"/><path d="M11.5 7v4"/></svg>' : '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><rect x="1" y="6" width="18" height="12" rx="2" ry="2"/><line x1="23" y1="13" x2="23" y2="11"/></svg>'}
          </div>
          <div>
            <div class="font-bold text-[#18392B] dark:text-white text-sm">${typeLabel}</div>
            <div class="rule-type-caption">${rule.type === 'temperature' ? (rule.temperature_source === 'ir_setpoint' ? 'AC target setting' : 'Physical sensor') : 'Battery alert (Notification only)'}</div>
          </div>
        </div>
      </td>
      <td class="px-5 py-4 align-middle font-medium text-gray-700 dark:text-gray-200 text-sm">${buildingLabel}</td>
      <td class="px-5 py-4 align-middle font-medium text-gray-700 dark:text-gray-200 text-sm">${floorLabel}</td>
      <td class="px-5 py-4 align-middle font-medium text-gray-700 dark:text-gray-200 text-sm">${roomLabel}</td>
      <td class="px-5 py-4 align-middle font-medium text-gray-500 dark:text-gray-400 text-xs">${nodeLabel}</td>
      <td class="px-5 py-4 align-middle">${conditionPill}</td>
      <td class="px-5 py-4 align-middle font-bold text-[#18392B] dark:text-emerald-300 text-sm">${rule.value} ${rule.unit}</td>
      <td class="px-5 py-4 align-middle">
        ${rule.type === 'temperature' && rule.duration ? `<span class="font-semibold text-gray-600 dark:text-gray-300 text-xs">${rule.duration} min</span>` : '<span class="font-semibold text-emerald-600 dark:text-emerald-400 text-xs">Instant</span>'}
      </td>
      <td class="px-5 py-4 align-middle text-center">${statusBadge}</td>
      <td class="px-5 py-4 align-middle text-center relative">
        <button type="button" class="actionDropdownBtn rule-action-menu-trigger" aria-label="${typeLabel} rule ${index + 1} actions" title="Rule actions" data-id="${rule.id}">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="1.5"></circle>
            <circle cx="12" cy="5" r="1.5"></circle>
            <circle cx="12" cy="19" r="1.5"></circle>
          </svg>
        </button>
        
        <div id="actionMenu-${rule.id}" class="action-menu hidden absolute right-4 top-10 w-36 bg-white dark:bg-slate-900 border border-gray-200 dark:border-white/10 rounded-xl z-50 overflow-hidden text-left shadow-2xl">
          <button class="editRuleBtn w-full px-4 py-2.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-slate-800 hover:text-[#10b981] font-semibold text-left transition-colors flex items-center gap-2 cursor-pointer border-0 bg-transparent" data-id="${rule.id}">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>
            Edit
          </button>
          <button class="toggleRuleBtn w-full px-4 py-2.5 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-slate-800 hover:text-[#10b981] font-semibold text-left transition-colors flex items-center gap-2 cursor-pointer border-0 bg-transparent" data-id="${rule.id}">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M18.36 6.64a9 9 0 1 1-12.73 0"></path><line x1="12" y1="2" x2="12" y2="12"></line></svg>
            ${isRuleActive ? 'Disable' : 'Enable'}
          </button>
          <div class="h-px bg-gray-100 dark:bg-slate-800 my-0.5"></div>
          <button class="deleteRuleBtn w-full px-4 py-2.5 text-xs text-red-500 hover:bg-red-50 dark:hover:bg-red-950/30 hover:text-red-600 font-semibold text-left transition-colors flex items-center gap-2 cursor-pointer border-0 bg-transparent" data-id="${rule.id}">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
            Delete
          </button>
        </div>
      </td>
    `;
    
    // Status button click listener for direct 1-click toggle
    const statusBtn = row.querySelector('.ruleStatusToggleBtn');
    if (statusBtn) {
      statusBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleRuleEnabled(rule.id);
      });
    }

    const actionBtn = row.querySelector('.actionDropdownBtn');
    const actionMenu = row.querySelector('.action-menu');

    row.querySelector('.editRuleBtn').addEventListener('click', () => {
      actionMenu.classList.add('hidden');
      editRule(rule.id);
    });
    row.querySelector('.toggleRuleBtn').addEventListener('click', () => {
      actionMenu.classList.add('hidden');
      toggleRuleEnabled(rule.id);
    });
    row.querySelector('.deleteRuleBtn').addEventListener('click', () => {
      actionMenu.classList.add('hidden');
      deleteRule(rule.id);
    });
    actionBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = actionMenu.classList.contains('hidden');
      document.querySelectorAll('.action-menu').forEach(menu => {
        menu.classList.add('hidden');
      });
      if (willOpen) {
        // Smart vertical positioning to prevent cutoff by table overflow container
        const scrollContainer = actionMenu.closest('.overflow-x-auto') || actionMenu.closest('.overflow-auto') || tbody.closest('.overflow-x-auto') || tbody.closest('.overflow-auto') || actionMenu.closest('#activeRulesModal');
        const isBottomRow = (idx >= pageRules.length - 2 && pageRules.length > 1) || (index >= filteredRules.length - 2 && filteredRules.length > 1);

        let openUpward = isBottomRow;
        if (scrollContainer) {
          const btnRect = actionBtn.getBoundingClientRect();
          const containerRect = scrollContainer.getBoundingClientRect();
          const spaceBelow = containerRect.bottom - btnRect.bottom;
          const spaceAbove = btnRect.top - containerRect.top;
          const menuHeight = 140;

          if ((spaceBelow < menuHeight || isBottomRow) && spaceAbove >= spaceBelow) {
            openUpward = true;
          }
        }

        if (openUpward) {
          actionMenu.classList.remove('top-10');
          actionMenu.classList.add('bottom-10');
          actionMenu.style.top = 'auto';
          actionMenu.style.bottom = '2.5rem';
        } else {
          actionMenu.classList.remove('bottom-10');
          actionMenu.classList.add('top-10');
          actionMenu.style.bottom = 'auto';
          actionMenu.style.top = '2.5rem';
        }
        actionMenu.style.zIndex = '9999';
        actionMenu.classList.remove('hidden');
      }
    });
    tbody.appendChild(row);
  });
}

function showNotification(message, duration = 3000) {
  const notification = document.createElement('div');
  notification.style.cssText = `
    position: fixed;
    top: 20px;
    right: 20px;
    background-color: rgba(15, 23, 42, 0.95);
    border: 2px solid rgb(16, 185, 129);
    color: white;
    padding: 12px 20px;
    border-radius: 12px;
    font-size: 13px;
    font-weight: bold;
    z-index: 1000;
    box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.5);
    animation: slideIn 0.3s ease-in-out;
  `;
  notification.textContent = message;
  document.body.appendChild(notification);
  
  setTimeout(() => {
    notification.style.animation = 'slideOut 0.3s ease-in-out';
    setTimeout(() => notification.remove(), 300);
  }, duration);
}

window.syncTriggeredNotifications = syncTriggeredNotifications;
window.initRuleComplianceBenchmarking = initRuleComplianceBenchmarking;
window.openActiveRulesModal = openActiveRulesModal;
window.closeActiveRulesModal = closeActiveRulesModal;

// ===== RULE COMPLIANCE BENCHMARKING ENGINE =====
async function initRuleComplianceBenchmarking(readyData = null) {
  if (!document.getElementById('violationHistoryTableBody')) return;

  let roomsList = [];
  let rulesList = [];

  try {
    let roomsResult = [];
    let rulesResult = [];
    let nodesResult = [];
    let floorsResult = [];
    let buildingsResult = [];
    let notificationsResult = [];

    if (readyData) ({roomsResult, rulesResult, nodesResult, floorsResult, buildingsResult, notificationsResult} = readyData);
    let ipcRulesLoaded = Boolean(readyData);
    if (!readyData && window.electron && typeof window.electron.invoke === 'function') {
      try {
        const [rData, notifRes] = await Promise.all([
          window.electron.invoke('rules-fetch-data'),
          window.electron.invoke('notifications-fetch-all')
        ]);
        if (rData?.success && notifRes?.success) {
          rulesResult = rData.rules || [];
          roomsResult = rData.rooms || [];
          nodesResult = rData.nodes || [];
          floorsResult = rData.floors || [];
          buildingsResult = rData.buildings || [];
          ipcRulesLoaded = true;
        }
        if (notifRes && notifRes.success) {
          notificationsResult = notifRes.data || [];
        }
      } catch (ipcErr) {
        console.warn('IPC rules benchmark fetch error, fallback to sb:', ipcErr);
      }
    }

    if (!ipcRulesLoaded && sb) {
      const [rRes, rulRes, nRes, fRes, bRes, notifRes] = await Promise.all([
        sb.from('rooms').select('*').order('created', { ascending: false }),
        sb.from('rules').select('*').order('created', { ascending: false }),
        sb.from('nodes').select('*'),
        sb.from('floors').select('*'),
        sb.from('buildings').select('*'),
        sb.from('notifications').select('*').order('created', { ascending: false })
      ]);
      const failed = [rRes,rulRes,nRes,fRes,bRes,notifRes].find(result => result?.error);
      if (failed) throw new Error(failed.error.message || 'Could not load alert history.');
      roomsResult = rRes.data || [];
      rulesResult = rulRes.data || [];
      nodesResult = nRes.data || [];
      floorsResult = fRes.data || [];
      buildingsResult = bRes.data || [];
      notificationsResult = notifRes?.data || [];
    } else if (!ipcRulesLoaded) {
      throw new Error('Room rules and alert history are unavailable.');
    }

    roomsList = roomsResult || [];
    rulesList = rulesResult || [];
    const allNodes = (nodesResult && nodesResult.length > 0) ? nodesResult : [];
    const rawNotifs = (notificationsResult || []).filter(notif => notif.type !== 'controller_installation');
    let notificationsList = rawNotifs.map(notif => {
      let content = notif.content || '';
      if (typeof content === 'string' && content.startsWith('__INBOX_DISMISSED__|||')) {
        content = content.replace('__INBOX_DISMISSED__|||', '');
      }
      return {
        ...notif,
        content: content
      };
    });

    // Merge persistent Violation Audit History from localStorage so Rule Management
    // data remains fully preserved even if notifications are deleted from the Notification page
    const getAuditFn = (typeof getStoredViolationAuditHistory === 'function' ? getStoredViolationAuditHistory : null) ||
                       (typeof window !== 'undefined' && typeof window.getStoredViolationAuditHistory === 'function' ? window.getStoredViolationAuditHistory : null);
    let auditViolations = [];
    if (getAuditFn) {
      auditViolations = getAuditFn();
    } else {
      try {
        auditViolations = JSON.parse((window.EcoTrackAccountStorage || localStorage).getItem('ecoTrack_violation_audit_history') || (window.EcoTrackAccountStorage || localStorage).getItem('ecoTrack_violationAuditHistory') || '[]');
      } catch (_) {}
    }
    if (Array.isArray(auditViolations)) {
      auditViolations.forEach(av => {
        if (String(av.id || '').startsWith('active-')) return; // Legacy synthetic snapshot, outside recorded alert history.
        const exists = notificationsList.some(n =>
          (n.id && av.id && String(n.id) === String(av.id)) ||
          (n.date === av.date && n.time === av.time && String(n.room_id) === String(av.room_id) && n.content === av.content)
        );
        if (!exists) {
          notificationsList.push(av);
        }
      });
    }

    // Create hierarchy mappings
    const buildingsMap = {};
    if (buildingsResult) buildingsResult.forEach(b => { buildingsMap[b.id] = b.name; });

    const floorsMap = {};
    if (floorsResult) floorsResult.forEach(f => { floorsMap[f.id] = { name: f.name, building_id: f.building_id }; });

    function formatTitleCase(str) {
      if (!str) return '';
      return String(str)
        .replace(/[_-]+/g, ' ')
        .replace(/\b([a-z])/g, (_, c) => c.toUpperCase())
        .trim();
    }

    roomsList.forEach(r => {
      const floor = floorsMap[r.floor_id];
      const rawBuilding = (floor && buildingsMap[floor.building_id]) || r.building_name || r.building || '';
      const rawFloor = (floor && floor.name) || r.floor_name || r.floor || '';
      const rawRoom = r.name || r.room_name || r.id || 'Room';

      const bName = formatTitleCase(rawBuilding);
      const fName = formatTitleCase(rawFloor);
      const rName = formatTitleCase(rawRoom);

      r.buildingName = bName;
      r.floorName = fName;
      r.roomName = rName;
    });

    const registeredLocations = [
      ...(buildingsResult || []).map(b => ({buildingKey:String(b.id), buildingName:formatTitleCase(b.name)})),
      ...(floorsResult || []).map(f => ({buildingKey:f.building_id && String(f.building_id),
        buildingName:formatTitleCase(buildingsMap[f.building_id]), floorKey:String(f.id), floorName:formatTitleCase(f.name)})),
      ...roomsList.map(r => {
        const buildingId = floorsMap[r.floor_id]?.building_id || r.building_id;
        return {buildingKey:buildingId ? String(buildingId) : r.buildingName, buildingName:r.buildingName,
          floorKey:r.floor_id ? String(r.floor_id) : r.floorName && JSON.stringify([r.buildingName,r.floorName]),
          floorName:r.floorName, roomKey:String(r.id), roomName:r.roomName};
      })
    ];

    const batteryRuleIds = new Set(rulesList.filter(rule => rule.type === 'battery').map(rule => String(rule.id)));

    // 4. Compile Violation History Events
    const historyEvents = [];
    const seenEventKeys = new Set();

    notificationsList.forEach(notif => {
      if (notif.triggered === false) return;
      if (isBatteryNotification(notif, batteryRuleIds)) return;
      if (isRoutineScheduleNotification(notif)) return;

      // Note: Historical violation records are preserved in the Violation History Board
      // even if the rule is currently disabled. Disabling pauses new evaluations, but does not wipe history.

      // If notification has no rule_id, verify it is truly an environmental violation
      const text = String(notif.content || notif.message || '');
      const textLower = text.toLowerCase();
      if (!notif.rule_id) {
        const isViolationText = (
          textLower.includes('temperature') ||
          textLower.includes('temp ') ||
          textLower.includes('threshold') ||
          textLower.includes('breach') ||
          textLower.includes('went above') ||
          textLower.includes('went below') ||
          textLower.includes('condition:')
        );
        if (!isViolationText) return;
      }

      const explicitId = notif.node_id || notif.nodeId;
      const parts = text.split('|||');
      const prefix = parts.length > 1 ? parts.shift().trim() : '';
      const cleanText = parts.join('|||').trim();
      const legacyName = notif.node || notif.control;
      const reference = explicitId || legacyName || prefix;
      const named = reference ? allNodes.filter(node => node.name === reference) : [];
      const matchedNode = (reference && allNodes.find(node =>
        [node.id, node.node_id, node.monitoring_id, node.device_id].includes(reference))) || (named.length === 1 ? named[0] : null);
      const identifiers = [matchedNode?.id, matchedNode?.node_id, matchedNode?.device_id,
        matchedNode?.name === explicitId ? null : explicitId].filter(Boolean);
      const nodeName = [notif.controller_name, notif.control_name, notif.node_name, notif.nodeName, notif.sensor_name,
        prefix, matchedNode?.name, legacyName].find(value => typeof value === 'string' && value.trim() &&
          !identifiers.includes(value) && !/^(?:node_|(?:ecotrack[-_])?(?:esp32(?:s3)?|heltec)[-_:]|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$)/i.test(value)) || 'Controller name unavailable';
      const matchedRule = rulesList.find(rule => String(rule.id) === String(notif.rule_id));
      const recordedRoomId = notif.room_id || notif.roomId || notif.room;
      const roomRef = recordedRoomId || matchedRule?.room_id || matchedNode?.room_id;
      let matchedRoom = roomRef && roomsList.find(room => String(room.id) === String(roomRef));
      if (!roomRef && !matchedRoom && text) {
        const matches = roomsList.filter(room => room.name && textLower.includes(room.name.toLowerCase()));
        if (matches.length === 1) matchedRoom = matches[0];
      }
      const actualMatch = cleanText.match(/(?:was|actual[:\s]*)\s*(-?\d+(?:\.\d+)?)\s*(?:°C|C)?/i);
      const recordedVal = actualMatch ? actualMatch[1] + '°C' : 'Unavailable';

      let conditionText = 'Threshold Exceeded';
      if (matchedRule) {
        conditionText = `${matchedRule.condition === 'above' ? '>' : matchedRule.condition === 'below' ? '<' : '=='} ${matchedRule.value}${matchedRule.unit || '°C'}`;
      } else {
        const condMatch = cleanText.match(/\(Condition:\s*([^)]+)\)/i);
        if (condMatch) {
          conditionText = condMatch[1];
        } else {
          const wentMatch = cleanText.match(/(?:went|is)\s+(above|below)\s+(\d+(?:\.\d+)?\s*°?C?)/i);
          if (wentMatch) {
            const sym = wentMatch[1].toLowerCase() === 'above' ? '>' : '<';
            const val = wentMatch[2].includes('°C') ? wentMatch[2] : `${wentMatch[2]}°C`;
            conditionText = `${sym} ${val}`;
          }
        }
      }

      const floorId = notif.floor_id || matchedRoom?.floor_id;
      const buildingId = notif.building_id || floorsMap[floorId]?.building_id || matchedRoom?.building_id;
      const buildingName = notif.building_name || formatTitleCase(buildingsMap[buildingId]) || matchedRoom?.buildingName || 'Building unavailable';
      const floorName = notif.floor_name || formatTitleCase(floorsMap[floorId]?.name) || matchedRoom?.floorName || 'Floor unavailable';
      const roomName = notif.room_name || matchedRoom?.roomName || 'Room unavailable';
      const buildingKey = String(buildingId || buildingName);
      const floorKey = String(floorId || JSON.stringify([buildingKey,floorName]));

      let timestampStr = '';
      let timestampEpoch = null;
      if (notif.created && Number.isFinite(Date.parse(notif.created))) {
        const d = new Date(notif.created);
        timestampEpoch = d.getTime();
        timestampStr = formatDateClean(d);
      } else if (notif.date && notif.time) {
        timestampStr = `${notif.date} • ${notif.time}`;
        const recorded = new Date(`${notif.date} ${notif.time}`).getTime();
        if (Number.isFinite(recorded)) timestampEpoch = recorded;
      } else {
        timestampStr = 'Time unavailable';
      }

      const eventKey = `${notif.id || ''}_${timestampEpoch}_${roomName}_${nodeName}`;
      if (!seenEventKeys.has(eventKey)) {
        seenEventKeys.add(eventKey);
        historyEvents.push({
          id: notif.id ? `evt-${notif.id}` : `evt-${historyEvents.length + 1}`,
          rawId: notif.id,
          timestamp: timestampStr,
          timestampEpoch: timestampEpoch,
          buildingKey, floorKey,
          roomKey: String(recordedRoomId || matchedRoom?.id || JSON.stringify([buildingKey,floorKey,roomName])),
          buildingName: buildingName,
          floorName: floorName,
          roomName: roomName,
          nodeName: nodeName,
          ruleCondition: conditionText,
          recordedValue: recordedVal,
          content: cleanText,
          severity: (recordedVal && parseFloat(recordedVal) >= 30) ? 'Critical' : 'Moderate',
          rule: matchedRule,
          room: matchedRoom,
          rawNotif: notif
        });
      }
    });

    // Also sync all existing valid violations into the persistent audit store
    if (typeof saveViolationToAuditHistory === 'function') {
      notificationsList.forEach(n => {
        if (
          n.triggered !== false &&
          !isBatteryNotification(n, batteryRuleIds) &&
          !isRoutineScheduleNotification(n)
        ) {
          saveViolationToAuditHistory(n);
        }
      });
    }

    historyEvents.sort((a, b) => b.timestampEpoch - a.timestampEpoch);
    currentViolationHistory = historyEvents;
    alertLocationDirectory = registeredLocations;

    if (!readyData) window.EcoDataBus?.mutate('rules:view', { rules, rooms, nodes, buildings, floors,
      benchmark: { roomsResult, rulesResult, nodesResult, floorsResult, buildingsResult, notificationsResult } });
    finishRulesInitialLoading();
    renderViolationHistoryTable();
  } catch (error) {
    console.warn('Rule compliance load error:', error);
    showRulesInitialLoadError(error);
  }
}

// ===== VIOLATION RANKINGS & HISTORY BOARD HELPERS =====
function formatDateClean(dateObj) {
  if (!dateObj || !(dateObj instanceof Date) || isNaN(dateObj.getTime())) {
    return 'Time unavailable';
  }
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const month = months[dateObj.getMonth()];
  const day = String(dateObj.getDate()).padStart(2, '0');
  const year = dateObj.getFullYear();
  let hours = dateObj.getHours();
  const mins = String(dateObj.getMinutes()).padStart(2, '0');
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 || 12;
  return `${month} ${day}, ${year} • ${hours}:${mins} ${ampm}`;
}

function renderHistoryTrend(events, level) {
  const plot = document.getElementById('historyTrendPlot');
  const summary = document.getElementById('historyTrendSummary');
  const title = document.getElementById('historyTrendTitle');
  const dated = events.filter(event => Number.isFinite(event.timestampEpoch));
  if (!dated.length || typeof Chart !== 'function') {
    historyTrendChart?.destroy();
    historyTrendChart = null;
    plot.hidden = true;
    title.textContent = 'Recorded alerts over time';
    summary.textContent = !events.length ? 'No recorded alerts to plot.' :
      !dated.length ? 'These alerts have no recorded date.' : 'Chart unavailable. Alert records are listed below.';
    return;
  }

  // History is newest first. Calendar buckets use the same local dates as the table.
  const newest = new Date(dated[0].timestampEpoch);
  const oldest = new Date(dated[dated.length - 1].timestampEpoch);
  const spanDays = (newest - oldest) / 86400000;
  const unit = spanDays > 730 ? 'year' : spanDays > 45 ? 'month' : 'day';
  function bucketStart(timestamp) {
    const date = new Date(timestamp);
    date.setHours(0, 0, 0, 0);
    if (unit !== 'day') date.setDate(1);
    if (unit === 'year') date.setMonth(0);
    return date;
  }
  const counts = new Map(), groups = new Map();
  for (const event of dated) {
    const key = bucketStart(event.timestampEpoch).getTime();
    counts.set(key, (counts.get(key) || 0) + 1);
    const id = event[level.key];
    if (!groups.has(id)) groups.set(id,{id, name:event[level.name], counts:new Map(), total:0});
    const group = groups.get(id);
    group.counts.set(key,(group.counts.get(key) || 0)+1);
    group.total++;
  }
  const format = new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: unit === 'year' ? undefined : 'short', day: unit === 'day' ? 'numeric' : undefined
  });
  const labels = [], values = [], buckets = [];
  for (const date = bucketStart(oldest); date <= newest;) {
    buckets.push(date.getTime());
    labels.push(format.format(date));
    values.push(counts.get(date.getTime()) || 0);
    if (unit === 'day') date.setDate(date.getDate() + 1);
    else if (unit === 'month') date.setMonth(date.getMonth() + 1);
    else date.setFullYear(date.getFullYear() + 1);
  }
  const peak = Math.max(...values);
  const undated = events.length - dated.length;
  const dimension = level.name.replace('Name','');
  title.textContent = 'Recorded alerts per ' + unit + ' by ' + dimension;
  summary.textContent = `${dated.length} dated alert${dated.length === 1 ? '' : 's'} · Peak of ${peak} (${labels[values.indexOf(peak)]})` +
    (undated ? ` · ${undated} without a recorded date` : '');
  plot.hidden = false;

  const theme = getComputedStyle(plot);
  const textColor = theme.getPropertyValue('--eco-secondary').trim();
  const ranked = [...groups.values()].sort((a,b) => b.total-a.total || a.name.localeCompare(b.name));
  const colors = [theme.getPropertyValue('--eco-accent').trim(), '#3b82f6', '#a78bfa', '#f59e0b', '#ec4899', '#94a3b8'];
  const series = ranked.slice(0, 5);
  if (ranked.length > series.length) {
    const other = {name:'Other '+dimension+'s', counts:new Map()};
    for (const group of ranked.slice(5)) for (const [key,count] of group.counts) {
      other.counts.set(key,(other.counts.get(key) || 0)+count);
    }
    series.push(other);
  }
  const data = { labels, datasets:series.map((group,index) => ({
    label:group.name, data:buckets.map(key=>group.counts.get(key) || 0),
    maxBarThickness:48, backgroundColor:colors[index], borderRadius:3
  })) };
  function chooseSeries(index) {
    if (!series[index]?.id) return;
    const select = document.getElementById(level.select);
    select.value = series[index].id;
    select.dispatchEvent(new Event('change', {bubbles:true}));
  }
  const options = { responsive: true, maintainAspectRatio: false, animation: false,
    onClick:(_, elements) => { if (elements.length) chooseSeries(elements[0].datasetIndex); },
    plugins: { legend: { position:'bottom', onClick:(_, item)=>chooseSeries(item.datasetIndex), labels:{color:textColor, usePointStyle:true, boxHeight:8} } },
    scales: {
      x: { stacked:true, grid: { display: false }, ticks: { color: textColor, maxTicksLimit: 8, maxRotation: 0 } },
      y: { stacked:true, beginAtZero: true, ticks: { color: textColor, precision: 0 }, grid: { color: theme.getPropertyValue('--eco-border').trim() } }
    }
  };
  if (historyTrendChart) {
    historyTrendChart.data = data;
    historyTrendChart.options = options;
    historyTrendChart.update('none');
  } else {
    historyTrendChart = new Chart(document.getElementById('historyTrendCanvas'), { type: 'bar', data, options });
  }
}

function renderViolationHistoryTable() {
  const tbody = document.getElementById('violationHistoryTableBody');
  if (!tbody || !rulesPageHasContent) return;

  const totalBadge = document.getElementById('violationHistoryTotalBadge');
  const pageInfo = document.getElementById('violationHistoryPageInfo');
  const prevBtn = document.getElementById('violationPrevPageBtn');
  const nextBtn = document.getElementById('violationNextPageBtn');
  const pagesContainer = document.getElementById('violationPaginationPages');

  const q = (violationHistorySearchQuery || '').trim().toLowerCase();
  const sevFilter = violationHistorySeverityFilter || 'all';

  let scoped = currentViolationHistory;
  let locations = [...alertLocationDirectory, ...currentViolationHistory];
  const unselectedParents = [];
  let breakdown = alertLocationLevels[0];
  for (const [index, level] of alertLocationLevels.entries()) {
    const select = document.getElementById(level.select);
    const choices = new Map();
    for (const item of locations) {
      const id = item[level.key];
      if (!id || !item[level.name] || choices.has(id)) continue;
      choices.set(id, [...unselectedParents.map(parent => item[parent.name]), item[level.name]].filter(Boolean).join(' / '));
    }
    const options = [['',level.all], ...[...choices].sort((a,b) => a[1].localeCompare(b[1]))];
    const selected = choices.has(select.value) ? select.value : '';
    if (options.length !== select.options.length || options.some(([key,label], i) =>
      select.options[i].value !== key || select.options[i].text !== label)) {
      select.replaceChildren(...options.map(([key,label]) => new Option(label,key)));
    }
    select.value = selected;
    select.disabled = !choices.size;
    if (selected) {
      scoped = scoped.filter(item => item[level.key] === selected);
      locations = locations.filter(item => item[level.key] === selected);
      breakdown = alertLocationLevels[Math.min(index+1, alertLocationLevels.length-1)];
    } else unselectedParents.push(level);
  }
  const filtered = scoped.filter(item => {
    if (sevFilter === 'critical' && item.severity !== 'Critical') return false;
    if (sevFilter === 'moderate' && item.severity !== 'Moderate') return false;

    if (q) {
      const hay = `${item.buildingName} ${item.floorName} ${item.roomName} ${item.nodeName} ${item.ruleCondition} ${item.content} ${item.timestamp}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  renderHistoryTrend(filtered, breakdown);
  const totalItems = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / violationHistoryPageSize));

  if (violationHistoryCurrentPage > totalPages) {
    violationHistoryCurrentPage = totalPages;
  }
  if (violationHistoryCurrentPage < 1) {
    violationHistoryCurrentPage = 1;
  }

  const startIndex = (violationHistoryCurrentPage - 1) * violationHistoryPageSize;
  const endIndex = Math.min(startIndex + violationHistoryPageSize, totalItems);
  const pageItems = filtered.slice(startIndex, endIndex);

  if (totalBadge) totalBadge.textContent = `${totalItems} Event${totalItems === 1 ? '' : 's'}`;
  if (pageInfo) {
    pageInfo.parentElement.style.display = totalPages > 1 ? '' : 'none';
    pageInfo.textContent = totalItems === 0
      ? 'No recorded alerts'
      : `Showing ${startIndex + 1} to ${endIndex} of ${totalItems} violations (Page ${violationHistoryCurrentPage} of ${totalPages})`;
  }

  const clearHistBtn = document.getElementById('clearViolationHistoryBtn');
  if (clearHistBtn) {
    clearHistBtn.disabled = totalItems === 0;
    if (totalItems === 0) {
      clearHistBtn.classList.add('opacity-50', 'cursor-not-allowed');
      clearHistBtn.classList.remove('hover:bg-rose-500/20', 'cursor-pointer');
    } else {
      clearHistBtn.classList.remove('opacity-50', 'cursor-not-allowed');
      clearHistBtn.classList.add('hover:bg-rose-500/20', 'cursor-pointer');
    }
  }

  if (prevBtn) prevBtn.disabled = violationHistoryCurrentPage <= 1;
  if (nextBtn) nextBtn.disabled = violationHistoryCurrentPage >= totalPages;

  if (pagesContainer) {
    let pagesHtml = '';
    const maxButtons = 5;
    let startPage = Math.max(1, violationHistoryCurrentPage - Math.floor(maxButtons / 2));
    let endPage = Math.min(totalPages, startPage + maxButtons - 1);
    if (endPage - startPage + 1 < maxButtons) {
      startPage = Math.max(1, endPage - maxButtons + 1);
    }

    if (startPage > 1) {
      pagesHtml += `<button type="button" class="page-num-btn px-2.5 py-1 text-xs font-bold rounded-lg border border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer" data-page="1">1</button>`;
      if (startPage > 2) {
        pagesHtml += `<span class="px-1 text-gray-400">...</span>`;
      }
    }

    for (let p = startPage; p <= endPage; p++) {
      const isActive = p === violationHistoryCurrentPage;
      pagesHtml += `
        <button type="button" class="page-num-btn px-2.5 py-1 text-xs font-bold rounded-lg border transition-all cursor-pointer ${isActive ? 'bg-[#10b981] text-white border-[#10b981] shadow-xs' : 'border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-slate-800'}" data-page="${p}">${p}</button>
      `;
    }

    if (endPage < totalPages) {
      if (endPage < totalPages - 1) {
        pagesHtml += `<span class="px-1 text-gray-400">...</span>`;
      }
      pagesHtml += `<button type="button" class="page-num-btn px-2.5 py-1 text-xs font-bold rounded-lg border border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer" data-page="${totalPages}">${totalPages}</button>`;
    }

    pagesContainer.innerHTML = pagesHtml;

    pagesContainer.querySelectorAll('.page-num-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const targetPage = parseInt(btn.dataset.page, 10);
        if (!isNaN(targetPage) && targetPage !== violationHistoryCurrentPage) {
          violationHistoryCurrentPage = targetPage;
          renderViolationHistoryTable();
        }
      });
    });
  }

  if (pageItems.length === 0) {
    tbody.innerHTML = `
      <tr class="text-center">
        <td colspan="10" class="px-5 py-14 text-center">
          <div class="flex flex-col items-center justify-center max-w-sm mx-auto">
            <div class="w-14 h-14 rounded-2xl bg-emerald-500/10 dark:bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30 flex items-center justify-center mb-3 shadow-xs">
              <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.8">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
                <polyline points="9 12 11 14 15 10"/>
              </svg>
            </div>
            <h4 class="font-bold text-sm text-slate-800 dark:text-white mb-1">No recorded alerts</h4>
            <p class="text-xs text-slate-500 dark:text-gray-400 leading-relaxed">
              No alert events match this view.
            </p>
          </div>
        </td>
      </tr>
    `;
    return;
  }

  let rowsHtml = '';
  pageItems.forEach((item, idx) => {
    const rowNum = startIndex + idx + 1;
    const isCritical = item.severity === 'Critical';
    const sevBadge = isCritical
      ? '<span class="px-2.5 py-1 rounded-full text-[11px] font-bold bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-400 border border-rose-300 dark:border-rose-500/30">Critical</span>'
      : '<span class="px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-400 border border-amber-300 dark:border-amber-500/30">Moderate</span>';

    const recordedClass = isCritical
      ? 'text-rose-600 dark:text-rose-400 font-bold font-mono'
      : 'text-amber-600 dark:text-amber-400 font-bold font-mono';

    rowsHtml += `
      <tr class="violation-row-hover hover:bg-gray-50/60 dark:hover:bg-slate-800/40 transition-colors">
        <td class="px-4 py-3 text-center font-mono text-gray-500 dark:text-gray-400 font-semibold">${rowNum}</td>
        <td class="px-4 py-3 whitespace-nowrap">
          <span class="font-medium text-gray-800 dark:text-gray-200 block">${ecoEscapeHtml(item.timestamp)}</span>
        </td>
        <td class="px-4 py-3 font-medium text-gray-800 dark:text-gray-200">${ecoEscapeHtml(item.buildingName)}</td>
        <td class="px-4 py-3 font-medium text-gray-800 dark:text-gray-200">${ecoEscapeHtml(item.floorName)}</td>
        <td class="px-4 py-3 font-bold text-gray-900 dark:text-white">${ecoEscapeHtml(item.roomName)}</td>
        <td class="px-4 py-3">
          <span class="font-semibold text-gray-800 dark:text-gray-200">${ecoEscapeHtml(item.nodeName)}</span>
        </td>
        <td class="px-4 py-3 font-semibold text-gray-700 dark:text-gray-300">${ecoEscapeHtml(item.ruleCondition)}</td>
        <td class="px-4 py-3 ${recordedClass}">${ecoEscapeHtml(item.recordedValue)}</td>
        <td class="px-4 py-3 text-center">${sevBadge}</td>
        <td class="px-4 py-3 text-right pr-4">
          <button type="button" class="view-violation-detail-btn px-3 py-1 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30 rounded-lg font-bold text-xs transition-all cursor-pointer inline-flex items-center gap-1 shadow-xs" data-id="${item.id}">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
              <circle cx="12" cy="12" r="3"></circle>
            </svg>
            <span>View Details</span>
          </button>
        </td>
      </tr>
    `;
  });

  tbody.innerHTML = rowsHtml;

  tbody.querySelectorAll('.view-violation-detail-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openViolationDetailModal(btn.dataset.id);
    });
  });
}

function openViolationDetailModal(eventId) {
  const item = currentViolationHistory.find(e => String(e.id) === String(eventId));
  if (!item) return;

  const modal = document.getElementById('violationDetailModal');
  if (!modal) return;

  const isCritical = item.severity === 'Critical';
  const severityBadge = document.getElementById('modalSeverityBadge');
  if (severityBadge) {
    severityBadge.textContent = isCritical ? 'Critical Breach' : 'Moderate Breach';
    severityBadge.className = isCritical
      ? 'text-xs font-bold px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-400 border border-rose-300 dark:border-rose-500/30'
      : 'text-xs font-bold px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-400 border border-amber-300 dark:border-amber-500/30';
  }

  const severityIcon = document.getElementById('modalSeverityIcon');
  if (severityIcon) {
    severityIcon.className = isCritical
      ? 'w-11 h-11 rounded-2xl bg-rose-500/15 text-rose-600 dark:text-rose-400 border border-rose-500/30 flex items-center justify-center shrink-0'
      : 'w-11 h-11 rounded-2xl bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 flex items-center justify-center shrink-0';
  }

  const eventIdEl = document.getElementById('modalEventIdText');
  if (eventIdEl) eventIdEl.textContent = `Event #${item.id}`;

  const bEl = document.getElementById('modalBuildingName');
  if (bEl) bEl.textContent = item.buildingName || 'Building unavailable';

  const fEl = document.getElementById('modalFloorName');
  if (fEl) fEl.textContent = item.floorName || 'Floor unavailable';

  const rEl = document.getElementById('modalRoomName');
  if (rEl) rEl.textContent = item.roomName || 'Room';

  const sNameEl = document.getElementById('modalControlName');
  if (sNameEl) sNameEl.textContent = item.nodeName || 'AC Control Unit';

  const sIdEl = document.getElementById('modalControlId');
  if (sIdEl) sIdEl.textContent = item.rawNotif?.node_id ? `Control ID: ${item.rawNotif.node_id}` : (item.room?.id ? `Room ID: ${item.room.id}` : 'AC Node Control');

  const recValEl = document.getElementById('modalRecordedValue');
  if (recValEl) {
    recValEl.textContent = item.recordedValue || 'Exceeded';
    recValEl.className = isCritical
      ? 'text-2xl font-black text-rose-600 dark:text-rose-400 font-mono'
      : 'text-2xl font-black text-amber-600 dark:text-amber-400 font-mono';
  }

  const compEl = document.getElementById('modalThresholdComparison');
  if (compEl) compEl.textContent = `Breached ${item.ruleCondition}`;

  const condEl = document.getElementById('modalRuleCondition');
  if (condEl) condEl.textContent = `${item.ruleCondition} Threshold Violation`;

  const timeEl = document.getElementById('modalTimestamp');
  if (timeEl) timeEl.textContent = item.timestamp;

  const notifMsgEl = document.getElementById('modalNotificationMessage');
  if (notifMsgEl) notifMsgEl.textContent = item.content || 'Environmental temperature rule threshold exceeded configured bounds.';

  const viewNotifBtn = document.getElementById('modalViewInNotificationsBtn');
  if (viewNotifBtn) {
    const rawNotifId = item.rawNotif?.id || item.id;
    const roomId = item.roomId || item.room_id || (item.room ? item.room.id : '');
    const notifUrl = `Notification.html?notif=${encodeURIComponent(rawNotifId)}${roomId ? `&room=${encodeURIComponent(roomId)}` : ''}`;
    viewNotifBtn.href = notifUrl;
    viewNotifBtn.onclick = () => {
      const navPayload = {
        room: roomId,
        notif: rawNotifId,
        highlight: rawNotifId,
        message: item.content,
        timestamp: Date.now()
      };
      try { sessionStorage.setItem('pendingNav', JSON.stringify(navPayload)); } catch (_) {}
      try { (window.EcoTrackAccountStorage || localStorage).setItem('ecoTrack_pendingNotificationNav', JSON.stringify(navPayload)); } catch (_) {}
    };
  }

  const deleteRecBtn = document.getElementById('modalDeleteViolationBtn');
  if (deleteRecBtn) {
    deleteRecBtn.onclick = () => {
      deleteSingleViolationRecord(item.id);
    };
  }

  modal.style.display = 'flex';
}

function closeViolationDetailModal() {
  const modal = document.getElementById('violationDetailModal');
  if (modal) modal.style.display = 'none';
}

function isRuleActiveAndEnabled(rule) {
  if (!rule) return false;
  if (rule.enabled === false || rule.enabled === 'false' || rule.enabled === 0) return false;
  if (rule.active === false || rule.active === 'false' || rule.active === 0) return false;
  if (rule.status === 'disabled' || rule.status === 'inactive') return false;
  return true;
}

function isBatteryNotification(notif, batteryRuleIds = new Set()) {
  if (!notif) return false;
  if (notif.rule_id && batteryRuleIds.has(String(notif.rule_id))) return true;
  const text = String(notif.content || notif.message || notif.title || '').toLowerCase();
  if (text.includes('battery')) return true;
  return false;
}

function isRoutineScheduleNotification(notif) {
  if (!notif) return false;
  if (notif.type === 'schedule' || notif.category === 'schedule' || notif.is_schedule) return true;
  if (notif.type === 'wake' || notif.type === 'sleep' || notif.type === 'system') return true;

  const text = String(notif.content || notif.message || notif.title || '').toLowerCase();
  return (
    text.includes('wake') ||
    text.includes('sleep') ||
    text.includes('schedule') ||
    text.includes('scheduled') ||
    text.includes('scheduler') ||
    text.includes('interval') ||
    text.includes('cycle') ||
    text.includes('routine')
  );
}
