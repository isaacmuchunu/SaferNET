import test from 'node:test';
import assert from 'node:assert/strict';
import { runLoad, validateSettings } from '../scripts/staging-load.mjs';

const settings = { base: 'http://127.0.0.1:8000/api/v1', targets: [{ path: '/dashboard', token: 'test', label: 'county' }], requests: 10, concurrency: 3 };
test('runner stays bounded and summarizes latency without tokens', async () => {
  let active = 0;
  let max = 0;
  const report = await runLoad(settings, async () => {
    active++;
    max = Math.max(max, active);
    await new Promise(resolve => setTimeout(resolve, 2));
    active--;
    return new Response('{}', { status: 200 });
  });
  assert.equal(max, 3);
  assert.equal(report.results[0].count, 10);
  assert.equal(report.passed, true);
  assert.equal(JSON.stringify(report).includes('token'), false);
});

test('runner fails for errors and refuses unexpected endpoints or remote HTTP', async () => {
  const report = await runLoad(settings, async () => new Response('', { status: 503 }));
  assert.equal(report.results[0].failures, 10);
  assert.equal(report.passed, false);
  assert.throws(() => validateSettings({ ...settings, base: 'http://public.example/api/v1', remote: true }));
  assert.throws(() => validateSettings({ ...settings, targets: [{ path: '/users', label: 'private', token: 'test' }] }));
});
