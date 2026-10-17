import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import Hybrid from '../hybrid/index.mjs';
const source = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const ackHelper = source.slice(source.indexOf('  function waitForConfigAck('), source.indexOf('  function waitForServiceWorkerActive('));
const sender = source.slice(source.indexOf('  async function sendConfigAndWait('), source.indexOf('  async function ensureReady('));

function startup(engineInit) {
  const listeners = new Set(), timers = new Set();
  const serviceWorker = {
    controller: { scriptURL: 'https://fixture.test/1k123.js' },
    addEventListener(type, callback) { listeners.add(callback); },
    removeEventListener(type, callback) { listeners.delete(callback); },
  };
  const context = vm.createContext({
    window: { __nexusIdbReady: Promise.resolve() }, navigator: { serviceWorker },
    log() {}, warn() {}, withTimeout: promise => promise,
    transportPhase() {},
    setTimeout(fn, ms) { const timer = setTimeout(fn, ms); timer.unref(); timers.add(timer); return timer; },
    clearTimeout(timer) { clearTimeout(timer); timers.delete(timer); },
    engine: { init: () => engineInit(listeners) },
  });
  vm.runInContext(ackHelper + sender, context);
  return { context, listeners, timers };
}

test('an acknowledgment during engine.init is captured immediately and clears timers/listeners', async () => {
  let attempts = 0;
  const { context, listeners, timers } = startup(async callbacks => {
    attempts++;
    for (const callback of callbacks) callback({ data: { nexus$type: 'configAck', ready: true } });
    await Promise.resolve();
  });
  const result = await context.sendConfigAndWait();
  assert.equal(result, true);
  assert.equal(attempts, 1);
  assert.equal(listeners.size, 0);
  assert.equal(timers.size, 0);
});

test('failed engine initialization cancels its outstanding ack listener', async () => {
  const { context, listeners, timers } = startup(async () => { throw new Error('engine failure'); });
  await assert.rejects(context.sendConfigAndWait(), /engine failure/);
  assert.equal(listeners.size, 0);
  assert.equal(timers.size, 0);
});

test('normal registration no longer waits for a redundant script probe', () => {
  const ready = source.slice(source.indexOf('  async function ensureReady('), source.indexOf('  // ── navigation', source.indexOf('  async function ensureReady(')));
  assert.equal(ready.slice(0, ready.indexOf('await registerServiceWorkerWithRecovery()')).includes('await probeServiceWorkerScript()'), false);
  assert.match(ready, /catch \(error\) \{[\s\S]*await probeServiceWorkerScript\(\)/);
});

test('page loading overlay is not cleared before the proxied frame loads and stalls are reported', () => {
  assert.doesNotMatch(source, /setTimeout\(function \(\) \{ setStatus\(''\); \}, 600\)/);
  assert.match(source, /navigation-stalled/);
  assert.match(source, /phase: 'proxied-frame-load'/);
});

test('default Bare-first startup never initializes Wisp and concurrent init is single-flight', async () => {
  const originalChannel = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = class { postMessage() {} };
  try {
    const hybrid = new Hybrid('', 'https://bare.test/api/bare/', 'https://bare.test/api/wsbridge/', '', '', 'bare-first');
    let bareCalls = 0, bridgeCalls = 0;
    hybrid.initWisp = () => { throw new Error('Wisp must stay unloaded'); };
    hybrid.bare.init = async () => { bareCalls++; await Promise.resolve(); };
    hybrid.bridge.init = async () => { bridgeCalls++; };
    await Promise.all(Array.from({ length: 20 }, () => hybrid.init()));
    assert.equal(bareCalls, 1); assert.equal(bridgeCalls, 1);
    assert.equal(hybrid.wisp, null);
    assert.equal(hybrid.ready, true);
    await hybrid.init();
    assert.equal(bareCalls, 1);
  } finally { globalThis.BroadcastChannel = originalChannel; }
});

test('Wisp-first still initializes its transport when selected', async () => {
  const originalChannel = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = class { postMessage() {} };
  try {
    const hybrid = new Hybrid('wss://bare.test/wisp/', 'https://bare.test/api/bare/', 'https://bare.test/api/wsbridge/', '', '', 'wisp-first');
    let calls = 0;
    hybrid.wisp = { init: async () => { calls++; } };
    await hybrid.init();
    assert.equal(calls, 1);
    assert.equal(hybrid.wispUnavailable, false);
  } finally { globalThis.BroadcastChannel = originalChannel; }
});

test('Hybrid has no unconditional dependency on the unused Wisp bundle', () => {
  const hybridSource = readFileSync(new URL('../hybrid/index.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(hybridSource, /^import .*['"].*e7px/m);
  assert.match(hybridSource, /await import\('\.\.\/e7px\/index\.mjs'\)/);
});
