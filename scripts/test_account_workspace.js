'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const source = read('public/js/account-storage.js');
const first = { id: 'profile-a', authUserId: 'subject-a', workspaceId: 'campus' };
const second = { id: 'profile-b', authUserId: 'subject-b', workspaceId: 'campus' };
const isolated = { id: 'profile-c', authUserId: 'subject-c', workspaceId: 'other-campus' };

test('a shared Windows profile uses separate caches for each administrator and workspace', () => {
  const values = new Map();
  const localStorage = {
    get length() { return values.size; },
    key(index) { return [...values.keys()][index] ?? null; },
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, value); },
    removeItem(key) { values.delete(key); }
  };
  const page = () => {
    const window = { localStorage };
    vm.runInNewContext(source, { window });
    return window.EcoTrackAccountStorage;
  };
  const switchTo = profile => {
    localStorage.setItem('ecoTrack_profile_user', JSON.stringify(profile));
    localStorage.removeItem('ecoTrack_require_login');
    return page();
  };
  const history = 'ecoTrack_loginHistory', notifications = 'ecoTrackNotificationReadState';
  localStorage.setItem(history, 'Unowned legacy history');
  const signInPage = page();
  const firstPage = switchTo(first);
  assert.equal(firstPage.getItem(history), null);
  signInPage.forProfile(first).setItem(history, 'First account history');
  firstPage.setItem(notifications, 'First read state');
  localStorage.setItem('ecoTrack_require_login', 'logout');
  assert.equal(firstPage.getItem(history), null);
  const secondPage = switchTo(second);
  assert.equal(secondPage.getItem(notifications), null);
  firstPage.setItem(notifications, 'Late write from first account');
  secondPage.setItem(notifications, 'Second read state');
  assert.deepEqual(Array.from(secondPage.keys()), [notifications]);
  assert.equal(switchTo(isolated).getItem(notifications), null);
  const restored = switchTo(first);
  assert.equal(restored.getItem(history), 'First account history');
  assert.equal(restored.getItem(notifications), 'First read state');
  assert.equal(localStorage.getItem(history), 'Unowned legacy history');
  assert.notEqual(restored.key(history), switchTo({ ...first, workspaceId: 'other-campus' }).key(history));
  const tariff = 'ecoTrack_tariff_rate';
  localStorage.setItem(tariff, '13.24');
  const newCampusProfile = { ...first, userType: 'admin' };
  const previousCampusProfile = { id: first.id, authUserId: first.authUserId };
  const newWorkspace = { ...isolated, userType: 'admin', isolatedWorkspace: true };
  switchTo(newWorkspace).restoreLegacyTariff(newWorkspace, newWorkspace);
  assert.equal(localStorage.getItem(tariff), '13.24');
  const account = switchTo(newCampusProfile);
  account.restoreLegacyTariff(second, newCampusProfile);
  assert.equal(account.getItem(tariff), null);
  account.restoreLegacyTariff(previousCampusProfile, newCampusProfile);
  assert.equal(account.getItem(tariff), '13.24');
  assert.equal(localStorage.getItem(tariff), null);
  assert.equal(switchTo(second).getItem(tariff), null);
});

test('local telemetry IPC requires an active campus administrator and rejects a failed switch', async () => {
  const main = read('src/main.js');
  const start = main.indexOf('let databaseSessionSync =');
  const end = main.indexOf("registerDatabaseHandler('telemetry-admin-request'", start);
  const handlers = {};
  let readCount = 0;
  let campusChecks = 0;
  const auth = {
    async setSession(session) {
      if (session.access_token === 'bad-token') return { error: new Error('Invalid credentials') };
      const user = session.access_token === 'campus-token'
        ? { id: first.authUserId, role: 'authenticated' }
        : { id: isolated.authUserId, role: 'ecotrack_workspace_admin' };
      return { data: { user, session: { user } } };
    },
    async signOut() {}
  };
  vm.runInNewContext(main.slice(start, end), {
    ipcMain: { handle(name, callback) { handlers[name] = callback; } }, Notification: {}, mainWindow: {},
    focusMainWindow() {}, runtimeResource: () => '', isTrustedDatabaseCaller: () => true,
    getSupabaseAdmin: () => ({ auth, async rpc() { campusChecks++; return { data: true }; } }),
    require(name) {
      if (name === './system-notifications') return { registerSystemNotifications() { return () => {}; } };
      assert.equal(name, './telemetry-local');
      return { async requestLocalRead() { readCount++; return { status: 200, body: '{}' }; } };
    },
    path, process: { env: {} }, __dirname: path.join(__dirname, '..', 'src')
  });
  const mirror = token => handlers['auth-set-session']({}, token ? { access_token: token, refresh_token: 'fixture' } : null);
  const readLocal = (target = '/api/telemetry') => handlers['local-api-read']({}, { method: 'GET', path: target });
  assert.equal((await readLocal()).success, false);
  assert.equal((await readLocal('/api/health')).success, true);
  assert.equal((await mirror('campus-token')).success, true);
  assert.equal((await readLocal()).success, true);
  assert.equal((await mirror('workspace-token')).success, true);
  assert.equal((await readLocal()).success, false);
  assert.equal((await mirror('bad-token')).success, false);
  assert.equal((await readLocal()).success, false);
  assert.equal((await mirror(null)).success, true);
  assert.equal((await readLocal()).success, false);
  assert.equal(campusChecks, 1);
  assert.equal(readCount, 2);
});
