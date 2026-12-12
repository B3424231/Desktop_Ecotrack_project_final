'use strict';
// Disposable HTTP/database/Auth fixtures; this suite cannot create real accounts.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const handlerModule = import(pathToFileURL(path.join(__dirname, '../supabase/functions/provision-admin/handler.mjs')).href);
const authId = '11111111-1111-4111-8111-111111111111';
const profile = { username: '  New Administrator  ', email: '  NEW@EXAMPLE.INVALID  ', password: 'FixturePassword#2026', workspaceName: ' New Campus ' };
async function fixture(options = {}) {
  const { createRegistrationHandler } = await handlerModule;
  const calls = [];
  const admin = {
    async rpc(name, data) {
      calls.push(['rpc', name, data]);
      if (name === 'ecotrack_auth_attempt') return { data: options.limited !== true, error: options.rateError || null };
      if (name === 'ecotrack_reserve_workspace_admin') return { data: { role: options.role || 'ecotrack_workspace_admin' }, error: options.insertError || null };
      if (name === 'ecotrack_cancel_workspace_admin') return { error: null };
      assert.equal(name, 'ecotrack_admin_verification_candidate');
      return { data: { auth_user_id: authId, is_active: true, is_archived: false }, error: null };
    },
    auth: { admin: { async getUserById() { return {data:{user:{id:authId,app_metadata:{ecotrack_verify_email:true}}},error:null}; }, async createUser(value) { calls.push(['createUser', value]); if (options.transportFailure) throw Error('Fixture transport failed'); return options.creation || { data: { user: { id: authId } }, error: null }; } } }
  };
  const handler = createRegistrationHandler({
    env: { get: name => options.unconfigured ? undefined : ({ SUPABASE_URL: 'https://isolated.invalid', SUPABASE_SERVICE_ROLE_KEY: 'fixture-server-only', SUPABASE_ANON_KEY: 'fixture-public' })[name] },
    createClient(url, key, config) { calls.push(['client', url, key, config]); return key === 'fixture-server-only' ? admin : {auth:{ async resend(input) { calls.push(['sendCode',input]); return {error:options.mailError||null}; }, async verifyOtp(input) { calls.push(['verifyCode',input]); return input.token==='123456' ? {data:{user:{id:authId,email_confirmed_at:'confirmed'},session:{access_token:'fixture'}},error:null} : {data:{},error:{}}; }, async signOut() {} }}; }
  });
  const send = (body = { action:'register-workspace', registration:profile }, method = 'POST') => handler(new Request('https://isolated.invalid/register', { method, ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) }));
  return { calls, send };
}
test('public signup succeeds without Authorization or an existing administrator session', async () => {
  const value = await fixture(); const response = await value.send(); const result = await response.json();
  assert.equal(response.status, 200); assert.match(result.adminId, /^admin_[0-9a-f]{32}$/); assert.equal(result.authUserId, authId);
  assert(!('access_token' in result)); assert.equal(value.calls.filter(call => call[0] === 'createUser').length, 1);
});
test('normalization and trusted server metadata prevent injected IDs, roles and sessions', async () => {
  const value = await fixture(); const response = await value.send({ action:'register-workspace', registration: { ...profile, id: 'existing', role: 'owner', authUserId: 'existing' }, approvalSession: { access_token: 'untrusted' } });
  const result = await response.json(); const record = value.calls.find(call => call[1] === 'ecotrack_reserve_workspace_admin')[2]; const user = value.calls.find(call => call[0] === 'createUser')[1];
  assert.equal(response.status, 200);
  assert.deepEqual(record,{p_username:'New Administrator',p_email:'new@example.invalid',p_workspace_name:'New Campus',p_id:result.adminId,p_invitation_hash:null});
  assert.deepEqual(user, { email: 'new@example.invalid', password: profile.password, role: 'ecotrack_workspace_admin', email_confirm: false, app_metadata: { ecotrack_profile_id: result.adminId, ecotrack_account_type: 'workspace-admin', ecotrack_verify_email: true } });
  assert.equal(value.calls.find(call => call[0] === 'client')[3].auth.persistSession, false);
});
test('invalid and oversized input is rejected before account access', async () => {
  for (const body of ['bad json', '{}', 'null', 'x'.repeat(4097), { action:'register',registration:profile }, { action:'register-workspace', registration: { ...profile, username: 'a' } }, { action:'register-workspace', registration: { ...profile, email: 'invalid' } }, { action:'register-workspace', registration: { ...profile, password: 'short' } }, { action:'register-workspace',registration:{...profile,workspaceName:''} }]) {
    const value = await fixture(); assert.equal((await value.send(body)).status, 400); assert.equal(value.calls.length, 0);
  }
});
test('preflight and unsupported methods do not access credentials or accounts', async () => {
  const value = await fixture(); const preflight = await value.send(undefined, 'OPTIONS'); assert.equal(preflight.status, 200); assert.match(preflight.headers.get('access-control-allow-methods'), /POST/);
  assert.equal((await value.send(undefined, 'GET')).status, 405); assert.equal(value.calls.length, 0);
});
test('rate limits hash identifiers and stop before creating accounts', async () => {
  const limited = await fixture({ limited: true }); const response = await limited.send(); assert.equal(response.status, 429); assert.equal(response.headers.get('retry-after'), '900'); assert.equal(limited.calls.filter(call => call[0] === 'insert' || call[0] === 'createUser').length, 0);
  const value = await fixture(); await value.send(); const keys = value.calls.filter(call => call[1] === 'ecotrack_auth_attempt').map(call => call[2].p_key); assert.equal(keys.length, 2); for (const key of keys) assert.match(key, /^[a-f0-9]{64}$/); assert.notEqual(keys[0], keys[1]);
});
test('unavailable rate limiting fails without creating accounts', async () => {
  const value = await fixture({ rateError: { message: 'Fixture unavailable' } }); assert.equal((await value.send()).status, 503); assert.equal(value.calls.filter(call => call[0] === 'insert' || call[0] === 'createUser').length, 0);
});
test('duplicate profiles fail without provisioning another Auth user', async () => {
  const value = await fixture({ insertError: { code: '23505' } }); assert.equal((await value.send()).status, 409); assert.equal(value.calls.filter(call => call[0] === 'createUser').length, 0);
});
test('definite Auth rejection removes only this unlinked new profile', async () => {
  const value = await fixture({ creation: { data: { user: null }, error: { status: 422 } } }); assert.equal((await value.send()).status, 409);
  const insertedId = value.calls.find(call => call[1] === 'ecotrack_reserve_workspace_admin')[2].p_id;
  assert.deepEqual(value.calls.find(call => call[1] === 'ecotrack_cancel_workspace_admin'), ['rpc', 'ecotrack_cancel_workspace_admin', {p_id:insertedId}]);
});
test('uncertain Auth transport does not delete a potentially committed profile or claim success', async () => {
  const value = await fixture({ transportFailure: true }); const response = await value.send(); assert.equal(response.status, 503); assert.match((await response.json()).error, /could not be confirmed/i); assert.equal(value.calls.filter(call => call[1] === 'ecotrack_cancel_workspace_admin').length, 0);
});
test('missing server configuration never returns a false receipt', async () => {
  const value = await fixture({ unconfigured: true }); assert.equal((await value.send()).status, 503); assert.equal(value.calls.length, 0);
});
test('mail failure creates only a pending account and verification requires the matching code', async () => {
  const value = await fixture({mailError:{message:'Fixture mail transport unavailable'}});
  const registration = await (await value.send()).json();
  assert.equal(registration.verificationRequired, true);
  assert.equal(registration.emailSent, false);
  assert.equal(value.calls.find(call=>call[0]==='createUser')[1].email_confirm,false);
  const body = { action:'verify', profile:{email:profile.email} };
  assert.equal((await value.send({...body,code:'999999'})).status,400);
  assert.deepEqual(await (await value.send({...body,code:'123456'})).json(),{verified:true});
  assert.equal((await value.send({profile})).status,400);
});
test('installed Supabase SDK forwards the reserved database role to Auth', async () => {
  const { createRegistrationHandler } = await handlerModule;
  const { createClient } = require('@supabase/supabase-js');
  const requests = [];
  const handler = createRegistrationHandler({
    env: { get: name => ({ SUPABASE_URL: 'https://sdk-registration-fixture.invalid', SUPABASE_SERVICE_ROLE_KEY: 'server-fixture-key', SUPABASE_ANON_KEY: 'publishable-fixture-key' })[name] },
    createClient: (url, key, options) => createClient(url, key, { ...options, global: { fetch: async (input, init) => {
      const target = new URL(String(input)); assert.equal(target.origin, 'https://sdk-registration-fixture.invalid');
      const body = JSON.parse(init.body); requests.push({ path: target.pathname, method: init.method, body });
      assert.equal(new Headers(init.headers).get('authorization'), target.pathname === '/auth/v1/resend' ? 'Bearer publishable-fixture-key' : 'Bearer server-fixture-key');
      if (target.pathname === '/auth/v1/resend') return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
      if (target.pathname === '/rest/v1/rpc/ecotrack_auth_attempt') return new Response('true', { headers: { 'Content-Type': 'application/json' } });
      if (target.pathname === '/rest/v1/rpc/ecotrack_reserve_workspace_admin') return new Response('{"role":"ecotrack_workspace_admin"}', { headers: { 'Content-Type': 'application/json' } });
      if (target.pathname === '/auth/v1/admin/users') return new Response(JSON.stringify({ id: authId, email: 'new@example.invalid' }), { headers: { 'Content-Type': 'application/json' } });
      assert.fail('Unexpected SDK request: ' + target.pathname);
    } } })
  });
  const response = await handler(new Request('https://function-fixture.invalid', { method: 'POST', body: JSON.stringify({ action:'register-workspace',registration:profile }) }));
  assert.equal(response.status, 200); const result = await response.json(); assert.equal(result.authUserId, authId);
  assert.equal(requests.length, 5); assert.equal(requests.filter(call => call.path === '/rest/v1/rpc/ecotrack_auth_attempt').length, 2);
  const inserted = requests.find(call => call.path === '/rest/v1/rpc/ecotrack_reserve_workspace_admin').body;
  const created = requests.find(call => call.path === '/auth/v1/admin/users').body;
  assert.equal(created.app_metadata.ecotrack_profile_id, inserted.p_id); assert.equal(inserted.p_id, result.adminId); assert.equal(created.password, profile.password);
  assert.equal(created.role,'ecotrack_workspace_admin');
});
