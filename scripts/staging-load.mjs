// Read-only, bounded load runner for disposable SaferNET staging deployments.
// Keep portal tokens in a local, permission-restricted manifest, never in Git.
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const allowed = new Set(['/dashboard', '/classrooms/live', '/reports/protection-summary']);

export function validateSettings({ base, targets, concurrency = 8, requests = 400, remote = false, p95 = 1500 }) {
  const url = new URL(base);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/api/v1')
      || (!loopback && (!remote || url.protocol !== 'https:'))
      || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Use a loopback API URL or explicitly approved HTTPS staging origin ending in /api/v1.');
  }
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > 400 ||
      targets.some(t => !allowed.has(t.path) || typeof t.token !== 'string' || !t.token || typeof t.label !== 'string' || !/^[A-Za-z0-9._-]{1,60}$/.test(t.label))) {
    throw new Error('Provide 1–400 named synthetic targets on supported read-only endpoints.');
  }
  for (const [name, value, max] of [['concurrency', concurrency, 40], ['requests', requests, 100000], ['p95', p95, 60000]]) {
    if (!Number.isInteger(value) || value < 1 || value > max) throw new Error('Invalid ' + name);
  }
  return { base: url.href.replace(/\/$/, ''), targets, concurrency, requests, p95 };
}

function percentile(samples, fraction) {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.ceil(sorted.length * fraction) - 1]) : null;
}

export async function runLoad(settings, request = fetch) {
  const { base, targets, concurrency, requests, p95 } = validateSettings(settings);
  const totals = new Map();
  let next = 0;
  const started = performance.now();
  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= requests) return;
      const target = targets[index % targets.length];
      const result = totals.get(target.label) || { samples: [], failures: 0, status: {} };
      totals.set(target.label, result);
      const start = performance.now();
      let status;
      try {
        const response = await request(base + target.path, {
          headers: { Accept: 'application/json', Authorization: 'Bearer ' + target.token },
          redirect: 'error', signal: AbortSignal.timeout(10000), cache: 'no-store'
        });
        status = String(response.status);
        // Consume the body so network timings include complete responses.
        await response.arrayBuffer();
        if (!response.ok) result.failures++;
      } catch {
        status = 'network_error';
        result.failures++;
      }
      result.status[status] = (result.status[status] || 0) + 1;
      result.samples.push(performance.now() - start);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, requests) }, worker));
  const results = [...totals].map(([label, value]) => ({
    label, count: value.samples.length, failures: value.failures, statuses: value.status,
    p50Ms: percentile(value.samples, 0.5), p95Ms: percentile(value.samples, 0.95), p99Ms: percentile(value.samples, 0.99)
  }));
  return { seconds: Math.round((performance.now() - started) / 10) / 100,
    requests, concurrency, p95TargetMs: p95, results,
    passed: results.every(r => r.failures === 0 && r.p95Ms <= p95) };
}

async function main() {
  if (process.env.SAFERNET_LOAD_CONFIRM !== 'SYNTHETIC_STAGING_ONLY') {
    throw new Error('Set SAFERNET_LOAD_CONFIRM=SYNTHETIC_STAGING_ONLY for a disposable synthetic deployment.');
  }
  const targets = JSON.parse(await readFile(process.env.SAFERNET_LOAD_TARGETS_FILE, 'utf8'));
  const result = await runLoad({
    base: process.env.SAFERNET_LOAD_BASE_URL || 'http://127.0.0.1:8000/api/v1',
    targets, concurrency: Number(process.env.SAFERNET_LOAD_CONCURRENCY || 8),
    requests: Number(process.env.SAFERNET_LOAD_REQUESTS || 400),
    p95: Number(process.env.SAFERNET_LOAD_P95_MS || 1500),
    remote: process.env.SAFERNET_LOAD_REMOTE === '1'
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
