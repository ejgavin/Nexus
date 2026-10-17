import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import Hybrid from '../hybrid/index.mjs';
const source = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const ackHelper = source.slice(source.indexOf('  function waitForConfigAck('), source.indexOf('  function waitForServiceWorkerActive('));
const sender = source.slice(source.indexOf('  async function sendConfigAndWait('), source.indexOf('  async function ensureReady('));
const readinessHelper = source.slice(source.indexOf('  function observeProxiedDocumentReady('), source.indexOf('  async function loadUrl('));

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
  assert.match(source, /navigation-document-ready/);
  assert.match(source, /observeProxiedDocumentReady\(contextWindow/);
});

test('proxied document readiness clears the startup overlay without waiting for all subresources', () => {
  const context = vm.createContext({});
  vm.runInContext(readinessHelper + '\nthis.observeReady = observeProxiedDocumentReady;', context);
  function target() {
    const listeners = new Map();
    return {
      listeners,
      addEventListener(type, callback) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(callback);
      },
      removeEventListener(type, callback) { listeners.get(type)?.delete(callback); },
      emit(type) { for (const callback of [...(listeners.get(type) || [])]) callback({ type }); },
    };
  }
  const doc = target();
  doc.readyState = 'loading';
  const frameWindow = target();
  frameWindow.document = doc;
  const signals = [];
  context.observeReady(frameWindow, (signal, state) => signals.push([signal, state]));
  assert.equal(signals.length, 0);
  doc.readyState = 'interactive';
  doc.emit('readystatechange');
  assert.deepEqual(signals, [['readystatechange', 'interactive']]);
  assert.equal(doc.listeners.get('DOMContentLoaded').size, 0);
  assert.equal(doc.listeners.get('readystatechange').size, 0);
  assert.equal(frameWindow.listeners.get('load').size, 0);
  doc.readyState = 'complete';
  frameWindow.emit('load');
  assert.equal(signals.length, 1);
});

test('Cinecat and its subdomains wait for complete loading, other sites remain interactive-ready', () => {
  const context = vm.createContext({ URL });
  vm.runInContext(readinessHelper + '\nthis.observeReady = observeProxiedDocumentReady;', context);
  for (const hostname of ['cinecat.eu', 'beta.cinecat.eu', 'example.com', 'notcinecat.eu']) {
    const listeners = new Map();
    const doc = { readyState: 'interactive',
      addEventListener(type, cb) { listeners.set(type, cb); },
      removeEventListener(type) { listeners.delete(type); } };
    const win = { document: doc,
      addEventListener(type, cb) { listeners.set('window:' + type, cb); },
      removeEventListener(type) { listeners.delete('window:' + type); } };
    let calls = 0;
    context.observeReady(win, () => calls++, 'https://' + hostname + '/media/test');
    const cinecat = hostname === 'cinecat.eu' || hostname === 'beta.cinecat.eu';
    assert.equal(calls, cinecat ? 0 : 1, hostname);
    if (cinecat) {
      listeners.get('DOMContentLoaded')({ type: 'DOMContentLoaded' });
      assert.equal(calls, 0);
      doc.readyState = 'complete';
      listeners.get('readystatechange')({ type: 'readystatechange' });
      assert.equal(calls, 1);
    }
  }
});

test('already-interactive proxied documents are recognized immediately', () => {
  const context = vm.createContext({});
  vm.runInContext(readinessHelper + '\nthis.observeReady = observeProxiedDocumentReady;', context);
  const listeners = new Map();
  const doc = {
    readyState: 'interactive',
    addEventListener(type, callback) { listeners.set(type, callback); },
    removeEventListener(type) { listeners.delete(type); },
  };
  const frameWindow = {
    document: doc,
    addEventListener(type, callback) { listeners.set('window:' + type, callback); },
    removeEventListener(type) { listeners.delete('window:' + type); },
  };
  let result;
  context.observeReady(frameWindow, (signal, state) => { result = [signal, state]; });
  assert.deepEqual(result, ['already-ready', 'interactive']);
  assert.equal(listeners.size, 0);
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
