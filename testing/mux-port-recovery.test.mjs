import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const workerSource = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const bundle = readFileSync(new URL('../q9vx/sj.all.js', import.meta.url), 'utf8');
const pageMux = readFileSync(new URL('../m4thx/index.js', import.meta.url), 'utf8');
const patchContext = {};
vm.runInNewContext(
  workerSource.slice(workerSource.indexOf('function patchScramjetMuxPortRecovery('), workerSource.indexOf('async function quietScramjetRetryWarnings(')),
  patchContext
);

const patchedResponder = patchContext.patchScramjetMuxPortResponder(bundle);
const patched = patchContext.patchScramjetMuxPortRecovery(patchedResponder);

test('patches the vendored BareMux responder and acquisition functions only', () => {
  assert.notEqual(patchedResponder, bundle);
  assert.match(patchedResponder, /await u\(r\.port\)/);
  assert.match(patchedResponder, /nexus-mux-recover/);
  assert.equal(patchContext.patchScramjetMuxPortResponder(patchedResponder), patchedResponder);
  assert.equal(patchContext.patchScramjetMuxPortResponder('unrecognized bundle'), 'unrecognized bundle');
  assert.equal(patchContext.patchScramjetMuxPortResponder(bundle + bundle), bundle + bundle);
  assert.notEqual(patched, bundle);
  assert.match(patched, /nexus-mux-recover/);
  assert.match(workerSource, /patchScramjetMuxPortRecovery\(patchScramjetMuxPortResponder\(patchScramjetPromiseCatch\(patchScramjetUrlReader\(source\)\)\)\)/);
  assert.equal(patchContext.patchScramjetMuxPortRecovery(patched), patched);
  assert.equal(patchContext.patchScramjetMuxPortRecovery('unrecognized bundle'), 'unrecognized bundle');
  assert.equal(patchContext.patchScramjetMuxPortRecovery(bundle + bundle), bundle + bundle);
});

test('recovers by requesting and ping-validating a fresh client SharedWorker port', async () => {
  const start = patched.indexOf('async function c(nexusAttempt=0){');
  const end = patched.indexOf('function u(e){', start);
  assert.ok(start >= 0 && end > start, 'patched BareMux function is present');

  class FakePort {
    constructor() { this.onmessage = null; this.peer = null; }
    start() {}
    close() {}
    postMessage(data) {
      queueMicrotask(() => this.peer?.onmessage?.({ data }));
    }
  }
  class FakeMessageChannel {
    constructor() {
      this.port1 = new FakePort();
      this.port2 = new FakePort();
      this.port1.peer = this.port2;
      this.port2.peer = this.port1;
    }
  }
  let recoveryRequests = 0;
  const client = {
    postMessage(message) {
      if (message.type === 'getPort') message.port.postMessage({ stale: true });
      if (message.type === 'nexus-mux-recover') {
        recoveryRequests += 1;
        message.port.postMessage({ valid: true });
      }
    },
  };
  const context = {
    MessageChannel: FakeMessageChannel,
    AggregateError,
    Promise,
    TypeError,
    Error,
    String,
    clearTimeout() {},
    setTimeout() { return 1; },
    queueMicrotask,
    self: { clients: { async matchAll() { return [client]; } } },
  };
  vm.runInNewContext(
    `async function u(port){if(!port||!port.valid)throw Error('invalid port')}\n${patched.slice(start, end)}\nglobalThis.acquirePort=c;`,
    context
  );

  const port = await context.acquirePort();
  assert.equal(port.valid, true);
  assert.equal(recoveryRequests, 1);
});

test('legacy getPort handoffs rotate a stale worker and transfer only the pingable port', async () => {
  const start = patchedResponder.indexOf('const nexusMuxWorkers=[];');
  const end = patchedResponder.indexOf('let h=null;', start);
  assert.ok(start >= 0 && end > start, 'patched BareMux responder is present');

  const listeners = [];
  const localStorage = { 'bare-mux-path': '/m4thx/worker.js?build=nexus-v119' };
  const transferred = {};
  class FakeSharedWorker {
    constructor(url) { this.url = url; this.port = { valid: url.includes('muxRecovery'), start() {} }; }
  }
  const context = {
    i: FakeSharedWorker,
    a: localStorage,
    s: { addEventListener(type, listener) { if (type === 'message') listeners.push(listener); } },
    o: function (value) { this.transferred = value; },
    u: async port => { if (!port?.valid) throw Error('stale worker'); },
    console: { debug() {} },
    URL,
    Date,
    String,
    encodeURIComponent,
    globalThis: { location: { href: 'https://nexus.test/', origin: 'https://nexus.test' }, __nexusSwBuild: 'nexus-v127' },
  };
  vm.runInNewContext(`${patchedResponder.slice(start, end)}\nglobalThis.respond=d;`, context);
  context.globalThis.respond('/m4thx/worker.js?build=nexus-v127', true);
  await listeners[0]({ data: { type: 'getPort', port: transferred, requestId: 'repair-shared-id' } });

  assert.equal(transferred.transferred.valid, true);
  assert.match(localStorage['bare-mux-path'], /build=nexus-v127/);
  assert.match(localStorage['bare-mux-path'], /muxRecovery=repair-shared-id/);
});

test('the page-side responder rotates to a versioned SharedWorker for recovery requests', () => {
  assert.match(pageMux, /nexus-mux-recover/);
  assert.match(pageMux, /nextNexusMuxPath\(currentNexusMuxPath\(e\), t\.data\.recoveryId \|\| t\.data\.requestId\)/);
  assert.match(pageMux, /nextNexusMuxPath\(currentNexusMuxPath\(e\), t\.data\.requestId\)/);
  assert.match(pageMux, /url\.searchParams\.set\('build', globalThis\.__nexusSwBuild\)/);
  assert.match(pageMux, /a\['bare-mux-path'\] = recoveryPath/);
});
