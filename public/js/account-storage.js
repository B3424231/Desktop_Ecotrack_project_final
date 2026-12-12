(function (root) {
  'use strict';
  if (root.EcoTrackAccountStorage) return;
  const storage = root.localStorage;

  function scope(profile) {
    const identity = profile?.authUserId || profile?.id;
    return identity ? JSON.stringify([String(identity), String(profile.workspaceId || 'campus')]) : null;
  }

  function activeScope() {
    try {
      if (storage.getItem('ecoTrack_require_login')) return null;
      return scope(JSON.parse(storage.getItem('ecoTrack_profile_user') || 'null'));
    } catch (_) { return null; }
  }

  // A page from the previous sign-in cannot repopulate a different account's cache.
  const owner = activeScope();
  function forScope(value, enabled) {
    const key = name => value ? `ecoTrackAccount:${value}:${name}` : null;
    return Object.freeze({
      key,
      keys() {
        if (!value || !enabled()) return [];
        const prefix = key('');
        return Array.from({ length: storage.length }, (_, index) => storage.key(index))
          .filter(item => item?.startsWith(prefix)).map(item => item.slice(prefix.length));
      },
      getItem(name) { const item = key(name); return item && enabled() ? storage.getItem(item) : null; },
      setItem(name, data) { const item = key(name); if (item && enabled()) storage.setItem(item, data); },
      removeItem(name) { const item = key(name); if (item && enabled()) storage.removeItem(item); }
    });
  }
  function forProfile(profile) {
    const value = scope(profile);
    return forScope(value, () => value === activeScope());
  }

  function restoreLegacyTariff(previous, profile) {
    if (!profile?.authUserId || profile.userType !== 'admin' || profile.isolatedWorkspace
      || !previous?.id || previous.id !== profile.id
      || (previous.authUserId && previous.authUserId !== profile.authUserId)
      || (previous.workspaceId && previous.workspaceId !== profile.workspaceId)
      || scope(profile) !== activeScope()) return;
    const tariffKey = 'ecoTrack_tariff_rate';
    const value = storage.getItem(tariffKey);
    if (!value?.trim() || !Number.isFinite(Number(value)) || Number(value) < 0) return;
    const account = forProfile(profile);
    if (account.getItem(tariffKey) === null) account.setItem(tariffKey, value);
    if (account.getItem(tariffKey) !== null) storage.removeItem(tariffKey);
  }

  root.EcoTrackAccountStorage = Object.freeze({
    ...forScope(owner, () => owner === activeScope()), scope: activeScope, forProfile, restoreLegacyTariff
  });
})(window);
