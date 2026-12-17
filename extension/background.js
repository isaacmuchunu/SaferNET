const EXTENSION_VERSION = '2.7.1';
const SYNC_ALARM_NAME = 'safernet_policy_sync_alarm';
const HEARTBEAT_ALARM_NAME = 'safernet_heartbeat_alarm';
const COMMAND_ALARM_NAME = 'safernet_classroom_command_alarm';
const QUEUE_ALARM_NAME = 'safernet_telemetry_flush_alarm';

const REQUEST_TIMEOUT_MS = 8000;

// The queue is bounded: on a long outage the oldest events are dropped rather
// than letting storage grow without limit, and the drop is counted so the loss
// is visible instead of silent.
const MAX_QUEUED_EVENTS = 500;
const MAX_ATTEMPTS = 8;
const BASE_BACKOFF_MS = 5000;
const MAX_BACKOFF_MS = 15 * 60 * 1000;

// An event no session can own. Dropped and counted rather than held forever.
const UNATTRIBUTABLE = 'unattributable';

// chrome.storage.local has no compare-and-swap, and a burst of tab events runs
// several queue writers at once. Every read-modify-write of the queue goes
// through this chain, so an append cannot be overwritten by a flush that read
// the same snapshot.
let queueLock = Promise.resolve();

function withQueueLock(work) {
  const result = queueLock.then(work, work);
  queueLock = result.then(() => undefined, () => undefined);

  return result;
}

async function ensureAlarms() {
  await chrome.alarms.create(SYNC_ALARM_NAME, { periodInMinutes: 2 });
  await chrome.alarms.create(HEARTBEAT_ALARM_NAME, { periodInMinutes: 5 });
  await chrome.alarms.create(COMMAND_ALARM_NAME, { periodInMinutes: 0.5 });
  await chrome.alarms.create(QUEUE_ALARM_NAME, { periodInMinutes: 0.5 });
}

async function startUp() {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  await chrome.storage.managed.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  await chrome.storage.local.remove(['apiBaseUrl', 'token', 'device_id', 'workstation_id', 'laboratory_id', 'learner_session_pinned']);
  await withQueueLock(async () => {
    const { telemetry_queue: queue = [], telemetry_dropped: dropped = 0 } =
      await chrome.storage.local.get(['telemetry_queue', 'telemetry_dropped']);
    const clean = queue.map(minimiseQueuedEvent).filter(Boolean);
    await chrome.storage.local.set({
      telemetry_queue: clean, telemetry_dropped: dropped + queue.length - clean.length
    });
  });
  await expireFocus();
  await ensureAlarms();
  await syncPoliciesFromDatabase();
  await refreshLearnerSession();
  await flushTelemetryQueue();
  await sendHeartbeat();
  await pollClassroomCommands();
}

chrome.runtime.onInstalled.addListener(startUp);
chrome.runtime.onStartup.addListener(startUp);

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === SYNC_ALARM_NAME) await syncPoliciesFromDatabase();
  if (alarm.name === HEARTBEAT_ALARM_NAME) await sendHeartbeat();
  if (alarm.name === COMMAND_ALARM_NAME) {
    await expireFocus();
    await pollClassroomCommands();
    await refreshLearnerSession();
  }
  // The worker is torn down between alarms, so a flush on every wake-up is what
  // makes delivery survive a restart rather than depending on a live timer.
  if (alarm.name === QUEUE_ALARM_NAME) await flushTelemetryQueue();
});

async function apiConfig() {
  const config = await chrome.storage.local.get([
    'learner_session_id',
    'learner_session_started_at',
    'rulesCount',
    'last_command_ids',
    'last_synced_at',
    'applied_revision',
    'policy_complete',
    'focus'
  ]);

  const managed = await chrome.storage.managed.get(['apiBaseUrl', 'token', 'workstation_id', 'device_id']);
  const url = new URL(managed.apiBaseUrl);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
      || url.username || url.password || url.search || url.hash
      || !positiveInteger(managed.device_id) || !managed.workstation_id || !managed.token) {
    throw new Error('Administrator-managed enrollment is missing or invalid.');
  }

  return { ...config, ...managed, apiBaseUrl: url.href.replace(/\/$/, '') };
}

async function apiFetch(path, options = {}) {
  const config = await apiConfig();
  if (!config.token) throw new Error('A school service token is required.');

  // Every request is bounded. Enforcement must never wait on a slow network,
  // and a request without a deadline is exactly how that happens.
  const signal = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS);

  const response = await fetch(`${config.apiBaseUrl}${path}`, {
    ...options,
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    signal,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${config.token}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    }
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const error = new Error(payload?.message || `SaferNET API returned HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }

  return response.json();
}

async function syncPoliciesFromDatabase() {
  try {
    const data = await apiFetch('/extension/sync');
    validatePolicy(data);
    const currentRules = await chrome.declarativeNetRequest.getDynamicRules();

    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: currentRules.map((rule) => rule.id),
      addRules: data.dnr_rules
    });

    await chrome.storage.local.set({
      revision: data.revision,
      content_hash: data.content_hash,
      institution: data.institution,
      nemis_code: data.nemis_code,
      policy_name: data.policy_name,
      enforce_safesearch: data.enforce_safesearch ?? true,
      enforce_youtube_strict: data.enforce_youtube_strict ?? true,
      blocked_domains: data.blocked_domains || [],
      allowed_domains: data.allowed_domains || [],
      blocked_categories: data.blocked_categories || [],
      // The browser holds a fixed number of dynamic rules, so the school's
      // policy may be larger than what is installed here. Record what the
      // server delivered rather than letting a partial ruleset read as whole.
      policy_complete: data.delivery?.complete ?? null,
      policy_total_domains: data.delivery?.total_domains ?? null,
      policy_installed_domains: data.delivery?.installed_domains ?? null,
      rulesCount: data.dnr_rules?.length || 0,
      // Written only on success, so it is the last time a policy was actually
      // installed rather than the last time one was attempted.
      last_synced_at: new Date().toISOString(),
      applied_revision: data.revision,
      last_error: null
    });

    return { success: true, count: data.dnr_rules?.length || 0 };
  } catch (error) {
    await chrome.storage.local.set({ last_error: error.message });
    return { success: false, message: error.message };
  }
}

/**
 * Ask the server which learner is signed in at this workstation.
 *
 * Attribution should not depend on someone pasting a session identifier into
 * the options page, and a learner change must be picked up on its own. Enrollment and
 * session attribution are controlled by the administrator and server.
 */
let sessionTransition = false;

async function refreshLearnerSession() {
  if (sessionTransition) return;
  try {
    const config = await apiConfig();
    if (!config.device_id && !config.workstation_id) return;

    const query = config.device_id
      ? `?device_id=${encodeURIComponent(config.device_id)}`
      : `?workstation_id=${encodeURIComponent(config.workstation_id)}`;

    const data = await apiFetch(`/extension/session${query}`);
    const resolved = data.session?.id ?? null;

    if (!sessionTransition && resolved !== (config.learner_session_id ?? null)) {
      await chrome.storage.local.set({
        learner_session_id: resolved,
        learner_session_started_at: data.session?.started_at ?? null,
        learner_name: data.session?.learner_name ?? null,
        session_reason: data.reason ?? null
      });
    }
  } catch (error) {
    await chrome.storage.local.set({ last_error: error.message });
  }
}

async function sendHeartbeat() {
  try {
    const config = await apiConfig();
    if (!config.workstation_id) throw new Error('A workstation identifier is required.');

    const stored = await chrome.storage.local.get(['last_error']);

    await apiFetch('/extension/heartbeat', {
      method: 'POST',
      body: JSON.stringify({
        workstation_id: config.workstation_id,
        device_id: positiveInteger(config.device_id),
        version: EXTENSION_VERSION,
        rules_count: config.rulesCount || 0,
        // Contact and enforcement are reported separately: this says when a
        // policy was last actually installed, which is absent while every sync
        // is failing.
        last_synced_at: config.last_synced_at ?? null,
        applied_revision: config.applied_revision ?? null,
        policy_complete: config.policy_complete ?? null,
        last_error: stored.last_error ? String(stored.last_error).slice(0, 500) : null
      })
    });
  } catch (error) {
    await chrome.storage.local.set({ last_error: error.message });
  }
}

async function pollClassroomCommands() {
  try {
    const config = await apiConfig();
    const laboratoryId = positiveInteger(config.laboratory_id);
    const suffix = laboratoryId ? `?laboratory_id=${laboratoryId}` : '';
    const data = await apiFetch(`/extension/commands${suffix}`);

    // Focus is state the server holds, with its own target, revision and
    // expiry. It is no longer inferred from whichever command happens to be
    // cached, so a lock without a target cannot read as a lock.
    const focus = activeFocus(data.focus);
    await chrome.storage.local.set({
      focus,
      focus_locked: Boolean(focus.locked),
      focus_url: focus.locked ? focus.url : null
    });

    // Each command kind is acknowledged separately, so a nudge arriving between
    // a lesson push and this poll no longer hides the lesson.
    const seen = config.last_command_ids || {};
    const next = { ...seen };

    for (const command of data.commands ?? (data.command ? [data.command] : [])) {
      if (!command?.command_id || seen[command.type] === command.command_id) continue;

      next[command.type] = command.command_id;
      await broadcastToTabs(command);

      if (command.type === 'CLASSROOM_PUSH_URL' && command.url) {
        const tabs = await chrome.tabs.query({});
        await Promise.all(tabs
          .filter((tab) => tab.id && isWebUrl(tab.url))
          .map((tab) => chrome.tabs.update(tab.id, { url: command.url }).catch(() => null)));
      }
    }

    await chrome.storage.local.set({ last_command_ids: next });
  } catch (error) {
    await chrome.storage.local.set({ last_error: error.message });
  }
}

async function broadcastToTabs(message) {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs
    .filter((tab) => tab.id && isWebUrl(tab.url))
    .map((tab) => chrome.tabs.sendMessage(tab.id, message).catch(() => null)));
}

/**
 * Whether the school's policy blocks a URL, using the cached policy.
 *
 * An approved exception outranks a parent-domain entry on an upstream list, so
 * the allowlist is consulted first and settles the question when it hits.
 */
function policyBlocks(url, config) {
  let hostname;

  try {
    hostname = new URL(url).hostname;
  } catch (_) {
    return false;
  }

  const covers = (entry) => hostname === entry || hostname.endsWith(`.${entry}`);

  if ((config.allowed_domains || []).some(covers)) return false;

  return (config.blocked_domains || []).some(covers);
}

// The last page view recorded per tab, so one navigation is not recorded twice
// when onUpdated and onActivated both fire for it.
const lastPageView = new Map();
const PAGE_VIEW_DEBOUNCE_MS = 4000;

/**
 * Records a page the learner actually reached.
 *
 * A blocked navigation is recorded once, by the navigation handler, as a block.
 * Recording it again here would put an "allowed" row for a blocked site in the
 * learner's history — the opposite of what happened, in the record most likely
 * to be read back during a safeguarding conversation.
 */
function recordPageView(tabId, url) {
  // Claimed synchronously, before any await. onUpdated and onActivated fire for
  // the same navigation within milliseconds of each other; checking after an
  // await lets both pass the guard and record the page twice.
  const previous = lastPageView.get(tabId);
  const now = Date.now();

  if (previous && previous.url === url && now - previous.at < PAGE_VIEW_DEBOUNCE_MS) {
    return Promise.resolve();
  }

  lastPageView.set(tabId, { url, at: now });

  return storePageView(url);
}

async function storePageView(url) {
  const config = await chrome.storage.local.get(['blocked_domains', 'allowed_domains']);
  if (policyBlocks(url, config)) return;

  await queueTelemetry(url);
}

chrome.tabs.onRemoved.addListener((tabId) => lastPageView.delete(tabId));

chrome.webNavigation.onBeforeNavigate.addListener(async (details) => {
  if (details.frameId !== 0 || !isWebUrl(details.url)) return;

  try {
    const config = await chrome.storage.local.get(['blocked_domains', 'allowed_domains']);
    const focus = await expireFocus();
    const destination = new URL(details.url);

    if (focus.locked) {
      const focusUrl = new URL(focus.url);
      if (destination.origin !== focusUrl.origin) {
        // Queued, never awaited: the redirect must not wait on the network.
        queueTelemetry(details.url, 'restrict', 'Classroom focus mode');
        await chrome.tabs.update(details.tabId, { url: focusUrl.href });
        return;
      }
    }

    if (policyBlocks(details.url, config)) {
      queueTelemetry(details.url, 'block', 'County policy domain block');
      const blockUrl = chrome.runtime.getURL('blocked.html')
        + `?url=${encodeURIComponent(destination.origin)}&category=Restricted+Domain&rule=County+Policy+Block`;
      await chrome.tabs.update(details.tabId, { url: blockUrl });
    }
  } catch (_) {
    // A malformed or browser-internal URL is ignored.
  }
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (isWebUrl(tab.url)) await recordPageView(tabId, tab.url);
  } catch (_) {}
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && isWebUrl(tab.url)) {
    await recordPageView(tabId, tab.url);
  }
});

/**
 * Record an event for delivery.
 *
 * The event is written to storage with a stable UUID and sent by the queue, so
 * it survives a failed request, a network outage and a service-worker restart.
 * Nothing here waits on the network, which is what keeps enforcement prompt.
 */
async function queueTelemetry(url, action = 'allow', reason = 'Learner navigation captured by SaferNET Shield') {
  if (sessionTransition) return;
  try {
    const config = await apiConfig();
    const destination = new URL(url);

    const event = {
      // Generated once and reused across retries: the server deduplicates on
      // it, so a retry after an ambiguous failure cannot double-count.
      event_uuid: crypto.randomUUID(),
      // Bound here, not at send time. A queued event belongs to the learner who
      // was signed in when it happened; resolving the session on flush would
      // hand one learner's browsing to whoever signed in next.
      learner_session_id: positiveInteger(config.learner_session_id),
      url: destination.origin,
      domain: destination.hostname,
      request_kind: 'top_level',
      action,
      enforcement_source: 'extension',
      severity: action === 'block' ? 'medium' : 'low',
      reason,
      occurred_at: new Date().toISOString(),
      metadata: null
    };

    await withQueueLock(async () => {
      const { telemetry_queue: queue = [], telemetry_dropped: dropped = 0 } =
        await chrome.storage.local.get(['telemetry_queue', 'telemetry_dropped']);

      const updated = [...queue, { event, attempts: 0, next_attempt_at: 0 }];
      const overflow = Math.max(0, updated.length - MAX_QUEUED_EVENTS);

      await chrome.storage.local.set({
        telemetry_queue: updated.slice(overflow),
        telemetry_dropped: dropped + overflow
      });
    });

    await flushTelemetryQueue();
  } catch (error) {
    await chrome.storage.local.set({ last_error: error.message });
  }
}

/**
 * Deliver what is queued, oldest first.
 *
 * A failure a retry could fix is backed off and kept; one the server has
 * rejected outright is dropped, because retrying it forever would block
 * everything behind it.
 */
function minimiseQueuedEvent(entry) {
  try {
    const url = new URL(entry.event.url);
    if (!isWebUrl(url.href)) return null;
    return { ...entry, event: {
      ...entry.event, url: url.origin, domain: url.hostname, metadata: null
    } };
  } catch {
    return null;
  }
}

async function flushTelemetryQueue() {
  return withQueueLock(async () => {
    const { telemetry_queue: queue = [] } = await chrome.storage.local.get(['telemetry_queue']);
    if (queue.length === 0) return;

    const config = await apiConfig();
    const currentSession = positiveInteger(config.learner_session_id);
    const sessionStartedAt = config.learner_session_started_at
      ? Date.parse(config.learner_session_started_at)
      : null;

    const now = Date.now();
    const remaining = [];
    let dropped = 0;
    let lastError = null;

    for (const queued of queue) {
      const entry = minimiseQueuedEvent(queued);
      if (!entry) {
        dropped++;
        continue;
      }
      if (entry.next_attempt_at > now) {
        remaining.push(entry);
        continue;
      }

      const sessionId = sessionFor(entry.event, currentSession, sessionStartedAt);

      // Nobody was signed in when this happened and nobody can own it now.
      // Holding it forever would clog the queue behind attributable events.
      if (sessionId === UNATTRIBUTABLE) {
        dropped++;
        continue;
      }

      // Held, not discarded: the session usually resolves within a poll or two,
      // and the browsing still happened.
      if (!sessionId) {
        remaining.push(entry);
        continue;
      }

      try {
        await apiFetch('/web-events', {
          method: 'POST',
          body: JSON.stringify({ ...entry.event, learner_session_id: sessionId })
        });
      } catch (error) {
        lastError = error.message;
        // A rejected event will be rejected again however often it is sent.
        const permanent = error.status >= 400 && error.status < 500 && error.status !== 429;
        const attempts = entry.attempts + 1;

        if (permanent || attempts >= MAX_ATTEMPTS) {
          dropped++;
          continue;
        }

        remaining.push({
          ...entry,
          attempts,
          next_attempt_at: now + Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (attempts - 1))
        });
      }
    }

    const stored = await chrome.storage.local.get(['telemetry_dropped']);
    await chrome.storage.local.set({
      telemetry_queue: remaining,
      telemetry_dropped: (stored.telemetry_dropped || 0) + dropped,
      ...(lastError ? { last_error: lastError } : {})
    });
  });
}

/**
 * The session an event belongs to: the one stamped on it when it was recorded,
 * always.
 *
 * An event queued before any session was known may fall back to the current one
 * only if that session was already open when the event happened. Attaching it
 * otherwise would put one learner's browsing on the next learner's record,
 * which is the whole reason the stamp exists.
 *
 * Returns the session id, UNATTRIBUTABLE when no session can ever own it, or
 * null to hold it until one resolves.
 */
function sessionFor(event, currentSession, sessionStartedAt) {
  if (event.learner_session_id) return event.learner_session_id;
  if (!currentSession || sessionStartedAt === null) return null;

  return Date.parse(event.occurred_at) >= sessionStartedAt ? currentSession : UNATTRIBUTABLE;
}


async function changeLearnerSession(action, learnerNumber, pin) {
  if (sessionTransition) return { success: false, message: 'Another session change is in progress.' };
  sessionTransition = true;
  try {
    if (action === 'sign-in') {
      if (typeof learnerNumber !== 'string' || !learnerNumber.trim() || learnerNumber.length > 100
          || typeof pin !== 'string' || pin.length < 4 || pin.length > 20) {
        return { success: false, message: 'Enter your learner number and assigned PIN.' };
      }
      // The enrollment middleware supplies device identity. The PIN is
      // transmitted only over the managed API and is never written to storage.
      const data = await apiFetch('/extension/sign-in', {
        method: 'POST',
        body: JSON.stringify({ learner_number: learnerNumber.trim(), pin })
      });
      if (!positiveInteger(data.session?.id) || !Number.isFinite(Date.parse(data.session?.started_at))) {
        throw new Error('The server did not return an authenticated session.');
      }
      await chrome.storage.local.set({
        learner_session_id: data.session.id,
        learner_session_started_at: data.session.started_at,
        learner_name: data.session.learner_name ?? null,
        session_reason: null
      });
    } else {
      await apiFetch('/extension/sign-out', { method: 'POST', body: JSON.stringify({}) });
      await chrome.storage.local.set({
        learner_session_id: null, learner_session_started_at: null,
        learner_name: null, session_reason: 'no_open_session'
      });
    }
    // Apply the newly authenticated learner group's policy without waiting for
    // the next scheduled sync. A sync failure retains the previous rules.
    await syncPoliciesFromDatabase();
    return { success: true };
  } catch (error) {
    return { success: false, message: error.status === 429
      ? 'Too many attempts. Please wait and try again.'
      : 'The session could not be changed. Check the connection and try again.' };
  } finally {
    sessionTransition = false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (['LEARNER_SIGN_IN', 'LEARNER_SIGN_OUT', 'LEARNER_SESSION_STATUS'].includes(message?.action)) {
    // A web page's content script is not a trusted session-control surface.
    if (sender.url !== chrome.runtime.getURL('popup.html')) {
      sendResponse({ success: false, message: 'Open SaferNET Shield to manage your session.' });
      return true;
    }

    (async () => {
      if (message.action === 'LEARNER_SESSION_STATUS') {
        await refreshLearnerSession();
        const state = await chrome.storage.local.get(['learner_session_id', 'learner_name', 'session_reason']);
        sendResponse({ success: true, signedIn: Boolean(state.learner_session_id), learnerName: state.learner_name });
      } else {
        sendResponse(await changeLearnerSession(
          message.action === 'LEARNER_SIGN_IN' ? 'sign-in' : 'sign-out',
          message.learnerNumber, message.pin
        ));
      }
    })().catch(() => sendResponse({ success: false, message: 'Session status unavailable.' }));
    return true;
  }

  if (message?.action === 'FORCE_SYNC_POLICY') {
    (async () => {
      const result = await syncPoliciesFromDatabase();
      await refreshLearnerSession();
      sendResponse(result);
    })();
    return true;
  }

  // The content script reports the page it loaded on, which catches in-page
  // navigations the tab events miss. It goes through the same recorder as those
  // events — sending it straight to the queue skipped the policy check and the
  // per-tab debounce, so every ordinary page load was recorded twice.
  if (message?.action === 'PAGE_VIEW_TELEMETRY') {
    recordPageView(sender.tab?.id ?? -1, message.url);
    sendResponse({ queued: true });
    return true;
  }

  if (message?.action === 'SUBMIT_EXCEPTION_REQUEST') {
    (async () => {
      try {
        const config = await apiConfig();
        const domain = message.domain || new URL(message.url).hostname;
        const response = await apiFetch('/extension/exception-requests', {
          method: 'POST',
          body: JSON.stringify({
            domain,
            reason: message.reason,
            workstation_id: config.workstation_id || null
          })
        });
        sendResponse({ success: true, requestId: response.request_id });
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true;
  }
});

function positiveInteger(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function isWebUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch (_) {
    return false;
  }
}


function activeFocus(focus) {
  if (focus?.locked === true && isWebUrl(focus.url)
      && Number.isFinite(Date.parse(focus.expires_at)) && Date.parse(focus.expires_at) > Date.now()) {
    return focus;
  }
  return { locked: false, url: null, revision: focus?.revision ?? 0, expires_at: null };
}

async function expireFocus() {
  const { focus } = await chrome.storage.local.get(['focus']);
  const active = activeFocus(focus);
  if (!active.locked) {
    await chrome.storage.local.set({ focus: active, focus_locked: false, focus_url: null });
  }
  return active;
}

function validatePolicy(data) {
  const domains = (values) => Array.isArray(values) && values.every((value) =>
    typeof value === 'string' && value.length <= 253 && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(value));
  if (!data || !Number.isSafeInteger(data.revision) || data.revision < 0
      || !Number.isSafeInteger(data.institution_id) || data.institution_id < 1
      || typeof data.content_hash !== 'string' || !/^[a-f0-9]{64}$/.test(data.content_hash)
      || !domains(data.blocked_domains) || !domains(data.allowed_domains)
      || !Array.isArray(data.dnr_rules) || data.dnr_rules.length === 0
      || data.delivery?.client !== 'browser_extension' || typeof data.delivery.complete !== 'boolean'
      || !Number.isSafeInteger(data.delivery.total_domains) || !Number.isSafeInteger(data.delivery.installed_domains)
      || data.delivery.installed_domains !== data.blocked_domains.length
      || data.delivery.total_domains < data.delivery.installed_domains
      || !Number.isFinite(Date.parse(data.synced_at))) {
    throw new Error('Invalid policy response; previous browser rules retained.');
  }
  const ids = new Set();
  for (const rule of data.dnr_rules) {
    if (!Number.isSafeInteger(rule?.id) || rule.id <= 0 || ids.has(rule.id)
        || !['allow', 'block', 'redirect', 'modifyHeaders'].includes(rule.action?.type) || !rule.condition) {
      throw new Error('Invalid browser rules; previous browser rules retained.');
    }
    ids.add(rule.id);
  }
}
