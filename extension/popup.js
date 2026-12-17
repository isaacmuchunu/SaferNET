document.addEventListener('DOMContentLoaded', async () => {
  const schoolEl = document.getElementById('school-name');
  const policyEl = document.getElementById('policy-name');
  const countEl = document.getElementById('rules-count');
  const syncedEl = document.getElementById('last-synced');
  const syncBtn = document.getElementById('sync-now-btn');
  const settingsBtn = document.getElementById('open-settings-btn');

  async function refreshPopupData() {
    const config = await chrome.storage.local.get([
      'institution',
      'policy_name',
      'rulesCount',
      'last_synced_at'
    ]);

    if (config.institution) schoolEl.textContent = config.institution;
    if (config.policy_name) policyEl.textContent = config.policy_name;
    if (config.rulesCount !== undefined) countEl.textContent = config.rulesCount;

    if (config.last_synced_at) {
      const d = new Date(config.last_synced_at);
      syncedEl.textContent = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } else {
      syncedEl.textContent = 'Never';
    }
  }

  const signIn = document.getElementById('learner-sign-in');
  const signOut = document.getElementById('learner-sign-out');
  const signInButton = document.getElementById('learner-submit');
  const learnerNumber = document.getElementById('learner-number');
  const pin = document.getElementById('learner-pin');
  const status = document.getElementById('session-status');
  const feedback = document.getElementById('session-feedback');

  async function refreshSession() {
    try {
      const result = await chrome.runtime.sendMessage({ action: 'LEARNER_SESSION_STATUS' });
      if (!result?.success) throw new Error('Session unavailable');
      status.textContent = result.signedIn
        ? 'Signed in as ' + (result.learnerName || 'learner')
        : 'No learner signed in.';
      signIn.hidden = result.signedIn;
      signOut.hidden = !result.signedIn;
    } catch {
      status.textContent = 'Session status unavailable.';
      signIn.hidden = true;
      signOut.hidden = true;
    }
  }

  signIn.addEventListener('submit', async (event) => {
    event.preventDefault();
    signInButton.disabled = true;
    feedback.textContent = 'Signing in…';
    try {
      const request = chrome.runtime.sendMessage({
        action: 'LEARNER_SIGN_IN', learnerNumber: learnerNumber.value, pin: pin.value
      });
      pin.value = '';
      const result = await request;
      feedback.textContent = result?.success ? 'Signed in.' : result?.message || 'Sign-in failed.';
      if (result?.success) learnerNumber.value = '';
    } catch {
      feedback.textContent = 'Sign-in unavailable. Try again.';
    } finally {
      pin.value = '';
      signInButton.disabled = false;
      await refreshSession();
    }
  });

  signOut.addEventListener('click', async () => {
    signOut.disabled = true;
    feedback.textContent = 'Signing out…';
    try {
      const result = await chrome.runtime.sendMessage({ action: 'LEARNER_SIGN_OUT' });
      feedback.textContent = result?.success ? 'Signed out.' : result?.message || 'Sign-out failed.';
    } catch {
      feedback.textContent = 'Sign-out unavailable. Contact your laboratory manager.';
    } finally {
      signOut.disabled = false;
      await refreshSession();
    }
  });

  await refreshSession();
  await refreshPopupData();

  syncBtn.addEventListener('click', () => {
    syncBtn.disabled = true;
    syncBtn.textContent = 'Syncing...';

    chrome.runtime.sendMessage({ action: 'FORCE_SYNC_POLICY' }, async (res) => {
      syncBtn.disabled = false;
      syncBtn.textContent = 'Sync Policy';
      await refreshPopupData();
    });
  });

  settingsBtn.addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });
});
