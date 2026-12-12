'use strict';

(() => {
  const markup = `
    <form id="audit-search" class="mt-5 flex flex-wrap items-end gap-3">
      <label class="grid max-w-full gap-1 text-sm font-semibold">Search
        <input id="audit-query" type="search" maxlength="120" placeholder="Actor ID, action or record" class="w-60 min-w-0 max-w-full rounded-lg border border-slate-300 px-3 py-2 dark:border-slate-600 dark:bg-slate-900">
      </label>
      <label class="grid gap-1 text-sm font-semibold">Module
        <select id="audit-module" aria-label="Module" class="rounded-lg border border-slate-300 px-3 py-2 dark:border-slate-600 dark:bg-slate-900">
          <option value="">All modules</option>
          <option>Authentication</option><option>Accounts</option><option>Staff</option><option>Maintenance</option>
          <option>Rules</option><option>Schedules</option><option>Device registry</option><option>Air conditioners</option><option>Notifications</option>
        </select>
      </label>
      <button class="rounded-lg bg-emerald-700 px-4 py-2 font-semibold text-white" type="submit">Apply</button>
    </form>
    <p id="audit-status" role="status" class="py-3 text-sm"></p>
    <div class="overflow-x-auto rounded-xl border border-slate-300 bg-white dark:border-slate-700 dark:bg-slate-900" tabindex="0" role="region" aria-label="Activity log results">
      <table class="w-full min-w-[40rem] text-left text-sm">
        <thead class="bg-slate-100 dark:bg-slate-800">
          <tr>
            <th scope="col" class="p-3">Date and time</th><th scope="col" class="p-3">Actor and role</th>
            <th scope="col" class="p-3">Module and action</th><th scope="col" class="p-3">Description</th>
            <th scope="col" class="p-3">Status</th><th scope="col" class="p-3">Notification reference</th>
          </tr>
        </thead>
        <tbody id="audit-rows"></tbody>
      </table>
    </div>
    <button id="audit-more" type="button" hidden class="mt-4 rounded-lg border border-slate-400 px-4 py-2 font-semibold hover:bg-slate-100 dark:hover:bg-slate-800">Load older activity</button>
  `;
  const mounted = new WeakSet();

  function render(entry) {
    const row = document.createElement('tr');
    row.className = 'border-t border-slate-200 dark:border-slate-800';
    const date = new Date(entry.occurred_at);
    const fields = [
      Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Unavailable',
      [entry.actor_role, entry.actor_id].filter(Boolean).join(' · '),
      [entry.module, entry.action].filter(Boolean).join(' · '),
      [entry.description, entry.record_id].filter(Boolean).join(' · '),
      entry.status,
      entry.notification_event_key,
    ];
    for (const field of fields) {
      const cell = document.createElement('td');
      cell.className = 'p-3 align-top [overflow-wrap:anywhere]';
      cell.textContent = field || '—';
      row.append(cell);
    }
    return row;
  }

  function mount(root) {
    if (!root || mounted.has(root)) return;
    mounted.add(root);
    root.innerHTML = markup;
    const form = root.querySelector('#audit-search');
    const query = root.querySelector('#audit-query');
    const module = root.querySelector('#audit-module');
    const status = root.querySelector('#audit-status');
    const table = root.querySelector('#audit-rows');
    const more = root.querySelector('#audit-more');
    let currentRequest = 0;
    let cursor = null;
    let filters = {};

    async function load(append = false) {
      const request = ++currentRequest;
      if (!append) {
        cursor = null;
        filters = { p_query: query.value.trim() || null, p_module: module.value || null };
        table.replaceChildren();
      }
      more.hidden = true;
      status.textContent = 'Loading activity…';
      try {
        await window.ecotrackAuthReady;
        if (request !== currentRequest) return;
        const client = window.supabaseClient || window.sb;
        if (!client?.rpc) throw new Error('Activity service unavailable');
        const result = await client.rpc('ecotrack_list_activity', {
          ...filters, p_before: cursor?.occurred_at ?? null, p_before_id: cursor?.id ?? null
        });
        if (request !== currentRequest) return;
        if (result.error) throw result.error;
        if (!Array.isArray(result.data)) throw new Error('Activity service unavailable');
        const entries = result.data.slice(0, 50);
        table.append(...entries.map(render));
        cursor = entries.at(-1) || null;
        more.hidden = result.data.length <= 50;
        status.textContent = table.rows.length ? `${table.rows.length} activities shown` : 'No activity matches these filters.';
      } catch (error) {
        if (request !== currentRequest) return;
        if (error?.code === '42501') {
          table.replaceChildren();
          cursor = null;
          status.textContent = 'Administrator access is required to view Activity Logs.';
        } else {
          status.textContent = 'Activity Logs could not be loaded. Try again.';
          more.hidden = !append;
        }
      }
    }

    form.addEventListener('submit', event => { event.preventDefault(); void load(); });
    more.addEventListener('click', () => void load(true));
    void load();
  }

  window.EcoTrackActivityLogs = { mount };
  mount(document.querySelector('[data-activity-logs="auto"]'));
})();
