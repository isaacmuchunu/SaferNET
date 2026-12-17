import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

function worker(initial = {}, managedOverrides = {}) {
  const state = { blocked_domains: [], allowed_domains: [], ...initial };
  const managed = { apiBaseUrl: 'https://school.test/api/v1', token: 'device-token', device_id: 7, workstation_id: 'LAB-7', ...managedOverrides };
  const listeners = {};
  const listener = key => ({ addListener(fn) { listeners[key] = fn; } });
  const redirects = [];
  const requests = [];
  let response = {};
  let rules = [{ id: 999, action: { type: 'block' }, condition: { urlFilter: 'blocked' } }];
  let rejectInstall = false;
  const storage = {
    get: async keys => Object.fromEntries(keys.map(key => [key, state[key]])),
    set: async values => Object.assign(state, values),
    remove: async keys => keys.forEach(key => delete state[key]),
    setAccessLevel: async () => {},
  };
  const chrome = {
    runtime: { onInstalled: listener('installed'), onStartup: listener('startup'), onMessage: listener('message'), getURL: x => x },
    alarms: { onAlarm: listener('alarm'), create: async () => {} },
    storage: { local: storage, managed: { get: async () => managed, setAccessLevel: async () => {} } },
    tabs: { onRemoved: listener('removed'), onActivated: listener('activated'), onUpdated: listener('updated'), update: async (_id, value) => redirects.push(value), query: async () => [] },
    webNavigation: { onBeforeNavigate: listener('navigate') },
    declarativeNetRequest: { getDynamicRules: async () => rules, updateDynamicRules: async update => { if (rejectInstall) throw new Error('Chrome rejected rules'); rules = update.addRules; } },
  };
  const context = vm.createContext({ chrome, URL, AbortSignal, crypto: webcrypto,
    fetch: async (url, options) => { requests.push({ url, options }); return { ok: true, json: async () => response }; } });
  vm.runInContext(fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8'), context);
  return { state, requests, redirects, listeners,
    run: source => vm.runInContext(source, context),
    response: value => { response = value; }, rules: () => rules, rejectInstall: () => { rejectInstall = true; } };
}

const policy = () => ({ revision: 2, institution_id: 1, content_hash: 'a'.repeat(64),
  synced_at: new Date().toISOString(), blocked_domains: [], allowed_domains: [],
  dnr_rules: [{ id: 1, action: { type: 'redirect' }, condition: { urlFilter: 'google' } }],
  delivery: { client: 'browser_extension', complete: true, installed_domains: 0, total_domains: 0 } });

test('local enrollment and pinned sessions cannot override managed configuration', async () => {
  const w = worker({ apiBaseUrl: 'https://attacker.test', token: 'other', device_id: 88, learner_session_pinned: true, learner_session_id: 22 });
  w.response({ session: { id: 3, started_at: '2026-01-01T00:00:00Z' } });
  await w.run('refreshLearnerSession()');
  assert.equal(w.requests[0].url, 'https://school.test/api/v1/extension/session?device_id=7');
  assert.equal(w.requests[0].options.headers.Authorization, 'Bearer device-token');
  assert.equal(w.requests[0].options.redirect, 'error');
  assert.equal(w.state.learner_session_id, 3);
});

test('unmanaged and insecure enrollment never sends credentials', async () => {
  for (const overrides of [{ token: undefined }, { apiBaseUrl: 'http://remote.test/api/v1' }, { device_id: 0 }]) {
    const w = worker({}, overrides);
    assert.equal((await w.run('syncPoliciesFromDatabase()')).success, false);
    assert.equal(w.requests.length, 0);
  }
});

test('malformed responses retain previous dynamic and cached policy', async () => {
  for (const response of [{}, { ...policy(), dnr_rules: [] }, { ...policy(), delivery: {} }, { ...policy(), blocked_domains: ['*'] }]) {
    const w = worker({ blocked_domains: ['old.example'] });
    w.response(response);
    assert.equal((await w.run('syncPoliciesFromDatabase()')).success, false);
    assert.equal(w.rules()[0].id, 999);
    assert.deepEqual(w.state.blocked_domains, ['old.example']);
  }
});

test('a valid empty domain list installs system rules and a Chrome rejection preserves the cache', async () => {
  const w = worker(); w.response(policy());
  assert.equal((await w.run('syncPoliciesFromDatabase()')).success, true);
  assert.equal(w.rules()[0].id, 1);
  const rejected = worker({ blocked_domains: ['old.example'] });
  rejected.response(policy()); rejected.rejectInstall();
  assert.equal((await rejected.run('syncPoliciesFromDatabase()')).success, false);
  assert.deepEqual(rejected.state.blocked_domains, ['old.example']);
});

test('expired focus releases during offline navigation and after worker restart', async () => {
  const state = { focus_locked: true, focus_url: 'https://lesson.test/', focus: { locked: true, url: 'https://lesson.test/', expires_at: '2020-01-01T00:00:00Z' } };
  for (let restart = 0; restart < 2; restart++) {
    const w = worker(state);
    await w.listeners.navigate({ frameId: 0, tabId: 1, url: 'https://outside.test/' });
    assert.equal(w.redirects.length, 0);
    assert.equal(w.state.focus_locked, false);
  }
});

test('unexpired focus remains enforced offline; domain filtering continues after expiry', async () => {
  const w = worker({ focus: { locked: true, url: 'https://lesson.test/', expires_at: '2099-01-01T00:00:00Z' } });
  await w.listeners.navigate({ frameId: 0, tabId: 1, url: 'https://outside.test/' });
  assert.equal(w.redirects[0].url, 'https://lesson.test/');
  const expired = worker({ blocked_domains: ['outside.test'], focus: { locked: true, url: 'https://lesson.test/', expires_at: '2020-01-01T00:00:00Z' } });
  await expired.listeners.navigate({ frameId: 0, tabId: 1, url: 'https://outside.test/' });
  assert.ok(expired.redirects[0].url.startsWith('blocked.html'));
});

test('allowlist precedence covers exact matches and parent/child combinations', () => {
  const w = worker();
  assert.equal(w.run("policyBlocks('https://ads.example.com/', {blocked_domains:['ads.example.com'],allowed_domains:['example.com']})"), false);
  assert.equal(w.run("policyBlocks('https://lessons.example.com/', {blocked_domains:['example.com'],allowed_domains:['lessons.example.com']})"), false);
  assert.equal(w.run("policyBlocks('https://ads.example.com/', {blocked_domains:['example.com'],allowed_domains:['lessons.example.com']})"), true);
});


test('compiler contract accepts Google, Bing and YouTube restricted-mode rules together', async () => {
  const w = worker();
  const response = policy();
  // Mirrors the three reserved system rules in BrowserPolicyCompiler.
  response.dnr_rules = [
    { id: 1, priority: 10, action: { type: 'redirect', redirect: { transform: { queryTransform: { addOrReplaceParams: [{ key: 'safe', value: 'active' }] } } } }, condition: { urlFilter: '||google.com/search', resourceTypes: ['main_frame'] } },
    { id: 2, priority: 10, action: { type: 'redirect', redirect: { transform: { queryTransform: { addOrReplaceParams: [{ key: 'adlt', value: 'strict' }] } } } }, condition: { urlFilter: '||bing.com/search', resourceTypes: ['main_frame'] } },
    { id: 3, priority: 10, action: { type: 'modifyHeaders', requestHeaders: [{ header: 'YouTube-Restrict', operation: 'set', value: 'Strict' }] }, condition: { requestDomains: ['youtube.com', 'www.youtube.com', 'm.youtube.com'], resourceTypes: ['main_frame', 'sub_frame', 'xmlhttprequest'] } }
  ];
  w.response(response);
  assert.equal((await w.run('syncPoliciesFromDatabase()')).success, true);
  assert.equal(w.rules().length, 3);
  assert.equal(w.rules()[2].action.type, 'modifyHeaders');
});

test('learner sign-in and sign-out use managed identity and never persist PINs', async () => {
  const w = worker();
  w.response({ session: { id: 42, learner_name: 'Test learner', started_at: '2026-10-14T10:00:00Z' } });
  const result = await w.run("changeLearnerSession('sign-in', 'L-42', '1234')");
  assert.equal(result.success, true);
  assert.equal(w.state.learner_session_id, 42);
  assert.equal(w.requests[0].url, 'https://school.test/api/v1/extension/sign-in');
  assert.equal(JSON.parse(w.requests[0].options.body).learner_number, 'L-42');
  assert.ok(!JSON.stringify(w.state).includes('1234'));
  w.response({ ended: 1 });
  assert.equal((await w.run("changeLearnerSession('sign-out')")).success, true);
  assert.equal(w.state.learner_session_id, null);
  assert.ok(w.requests.some(request => request.url.endsWith('/extension/sign-out')));
});

test('session control rejects messages from a content script', async () => {
  const w = worker();
  let result;
  w.listeners.message({ action: 'LEARNER_SIGN_OUT' }, { url: 'https://lesson.test/' }, value => { result = value; });
  assert.equal(result.success, false);
  assert.equal(w.requests.length, 0);
});

test('new and previously queued telemetry contain only a site origin and no title or query', async () => {
  const prior = { event: { event_uuid: 'legacy', learner_session_id: null, url: 'https://old.example/secret?key=private#fragment', domain: 'old.example', metadata: { page_title: 'Private' }, occurred_at: '2026-10-14T10:00:00Z' }, attempts: 0, next_attempt_at: Date.now() + 10000 };
  const w = worker({ telemetry_queue: [prior] });
  await w.run("queueTelemetry('https://lesson.test/private?token=secret#fragment')");
  const queue = w.state.telemetry_queue;
  assert.equal(queue.length, 2);
  assert.equal(queue[0].event.url, 'https://old.example');
  assert.equal(queue[1].event.url, 'https://lesson.test');
  assert.equal(queue[0].event.metadata, null);
  assert.equal(queue[1].event.metadata, null);
  assert.ok(!JSON.stringify(queue).includes('secret'));
});
