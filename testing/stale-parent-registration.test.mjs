import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('an indefinitely pending old parent does not prevent current embed registration recovery', async () => {
  const html = await readFile(new URL('../embed.html', import.meta.url), 'utf8');
  const source = html.slice(html.indexOf('  async function registerServiceWorkerWithRecovery()'), html.indexOf('  async function inspectServiceWorkerEnvironment()'));
  const registration = { scope: 'https://nexus.test/embed.html' };
  const events = [];
  let calls = 0;
  const handoff = { async recover(build) { calls++; assert.equal(build, 'nexus-v142'); return registration; } };
  const context = vm.createContext({
    window: { __nexusSwBuild: 'nexus-v142', NexusWorkerHandoff: handoff }, NexusWorkerHandoff: handoff, NEXUS_BASE: '/',
    registerServiceWorkerAttempt: async () => { throw Object.assign(new Error('timeout'), { name: 'NexusTimeoutError' }); },
    parentServiceWorkerRegistrationPromise: () => { throw new Error('must not wait for stale parent'); },
    readParentServiceWorkerState: () => ({ status: 'starting', build: 'nexus-v81' }),
    transportErrorDetails: error => error.message,
    transportPhase: (...args) => events.push(args),
  });
  vm.runInContext(source, context);
  const result = await context.registerServiceWorkerWithRecovery();
  assert.equal(result.registration, registration);
  assert.equal(result.source, 'independent-scoped-recovery');
  assert.equal(calls, 1);
  assert.equal(events[0][0], 'service-worker-independent-recovery-start');
});
