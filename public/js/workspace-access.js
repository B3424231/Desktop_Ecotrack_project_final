(async function () {
  'use strict';
  const panel = document.getElementById('workspace-access');
  if (!panel) return;
  const client = window.supabaseClient;
  const status = panel.querySelector('[role="status"]');
  const form = panel.querySelector('form');
  const receipt = panel.querySelector('[data-workspace-receipt]');
  const isolatedPage = panel.dataset.workspacePage === 'true';
  const signOut = document.getElementById('workspace-sign-out');

  async function endSession() {
    localStorage.setItem('ecoTrack_require_login', 'logout');
    for (const key of ['userToken', 'ecoTrack_auth_token', 'ecoTrack_refresh_token', 'ecoTrack_profile_user',
      'ecoTrack_remember_email', 'ecoTrack_remember_username']) localStorage.removeItem(key);
    sessionStorage.clear();
    await Promise.allSettled([
      client?.auth.signOut({ scope: 'local' }),
      window.electron?.invoke?.('auth-set-session', null)
    ]);
    window.location.replace('login.html');
  }

  signOut?.addEventListener('click', endSession);
  if (!client) return;
  let profile;
  try {
    const response = await client.rpc('ecotrack_workspace_profile');
    if (response.error) throw response.error;
    profile = response.data;
    if (!profile?.workspaceId || localStorage.getItem('ecoTrack_require_login')) throw new Error('Sign in required.');
  } catch (_) {
    if (isolatedPage) status.textContent = 'Your workspace could not be verified. Sign out or reload to try again.';
    return;
  }
  if (profile.isolatedWorkspace !== isolatedPage) {
    if (isolatedPage) window.location.replace('profile.html');
    return;
  }
  panel.hidden = false;
  panel.querySelector('[data-workspace-name]').textContent = profile.workspaceName;
  const account = panel.querySelector('[data-workspace-account]');
  if (account) account.textContent = profile.email;
  form.hidden = false;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('button');
    if (button.disabled) return;
    button.disabled = true;
    receipt.hidden = true;
    receipt.querySelector('input').value = '';
    status.textContent = 'Creating an invitation…';
    try {
      const { data, error } = await client.rpc('ecotrack_create_workspace_invite', { p_email: form.elements.email.value.trim() });
      if (error || !data) throw error || new Error('Invitation could not be created.');
      receipt.querySelector('input').value = data;
      receipt.hidden = false;
      status.textContent = 'Share this code with the email address you entered. It expires in 48 hours.';
    } catch (error) {
      status.textContent = error.code === '42501' ? 'A verified administrator session is required.' : 'Invitation could not be created. Try again.';
    } finally {
      button.disabled = false;
    }
  });
})();
