import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const helper = readFileSync(new URL('../nexus-worker-handoff.js', import.meta.url), 'utf8');
const workerSource = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const lifecycle = workerSource.slice(0, workerSource.indexOf("// Scramjet's service-worker constructor"));
class Target extends EventTarget {
  constructor(build, state = 'activated') { super(); this.scriptURL = `https://nexus.test/1k123.js?build=${build}`; this.state = state; this.messages = []; }
  postMessage(data) { this.messages.push(data); if (this.receive) this.receive(data); }
}
function setup(activeBuild = 'old', waitingBuild = 'new') {
  const active = new Target(activeBuild), waiting = waitingBuild ? new Target(waitingBuild, 'installed') : null;
  const container = new EventTarget(); container.controller = active;
  const registration = new EventTarget(); Object.assign(registration, { active, waiting, installing: null, updates: 0 });
  registration.update = async () => { registration.updates++; };
  const events = [], timers = new Set();
  const window = { navigator: { serviceWorker: container }, location: new URL('https://nexus.test/embed.html') };
  vm.runInNewContext(helper, { window, URL, Map, Date,
    setTimeout(fn, ms) { const id = setTimeout(() => { timers.delete(id); fn(); }, ms); timers.add(id); return id; },
    clearTimeout(id) { clearTimeout(id); timers.delete(id); }
  });
  const wait = options => window.NexusWorkerHandoff.wait(registration, 'new', {
    timeoutMs: 350, onState: (status, data) => events.push({ status, data }), ...options
  });
  return { window, registration, container, active, waiting, events, timers, wait };
}
test('waiting worker is told to activate, then claim, without another update job', async () => {
  const s = setup();
  s.waiting.receive = data => {
    if (data.type === 'nexus-worker-activate') queueMicrotask(() => {
      s.registration.active = s.waiting; s.registration.waiting = null; s.waiting.state = 'activated';
      s.waiting.dispatchEvent(new Event('statechange'));
    });
    if (data.type === 'nexus-worker-claim') queueMicrotask(() => {
      s.container.controller = s.waiting; s.container.dispatchEvent(new Event('controllerchange'));
    });
  };
  assert.equal(await s.wait(), s.registration);
  assert.deepEqual(s.waiting.messages.map(m => m.type), ['nexus-worker-activate', 'nexus-worker-claim']);
  assert.equal(s.active.messages[0].type, 'nexus-worker-retire'); assert.equal(s.registration.updates, 0); assert.equal(s.timers.size, 0);
});
test('active current worker still has to claim an old-controlled document', async () => {
  const s = setup('new', null); s.container.controller = new Target('old');
  s.active.receive = () => queueMicrotask(() => { s.container.controller = s.active; s.container.dispatchEvent(new Event('controllerchange')); });
  await s.wait(); assert.equal(s.active.messages[0].type, 'nexus-worker-claim');
});
test('already-current controller needs no lifecycle messages or updates', async () => {
  const s = setup('new', null); await s.wait();
  assert.equal(s.active.messages.length, 0); assert.equal(s.registration.updates, 0); assert.equal(s.timers.size, 0);
});
test('an activating current worker is not replaced by a competing update', async () => {
  const s = setup('new', null); s.active.state = 'activating'; s.container.controller = new Target('old');
  const waiting = s.wait();
  assert.equal(s.registration.updates, 0);
  queueMicrotask(() => { s.active.state = 'activated'; s.container.controller = s.active; s.active.dispatchEvent(new Event('statechange')); });
  await waiting; assert.equal(s.registration.updates, 0);
});
test('activation-only wait does not falsely require document control', async () => {
  const s = setup('new', null); s.container.controller = null;
  await s.wait({ requireControl: false }); assert.equal(s.active.messages.length, 0);
});
test('state/updatefound events attach to a newly installing worker without update storms', async () => {
  const s = setup('old', null);
  s.registration.update = async () => {
    s.registration.updates++;
    s.registration.installing = new Target('new', 'installing');
    s.registration.dispatchEvent(new Event('updatefound'));
    queueMicrotask(() => {
      const fresh = s.registration.installing; fresh.state = 'activated';
      s.registration.active = fresh; s.registration.installing = null; s.container.controller = fresh;
      fresh.dispatchEvent(new Event('statechange'));
    });
  };
  await s.wait(); assert.equal(s.registration.updates, 1); assert.equal(s.timers.size, 0);
});
test('unresponsive waiting worker times out cleanly; polling and listeners do not leak', async () => {
  const s = setup(); await assert.rejects(s.wait(), /did not take control/);
  assert.equal(s.waiting.messages.length, 1); assert.equal(s.registration.updates, 0); assert.equal(s.timers.size, 0);
  s.container.dispatchEvent(new Event('controllerchange')); s.waiting.dispatchEvent(new Event('statechange'));
  assert.equal(s.timers.size, 0);
});
test('a worker from another origin/scope/build cannot be treated as current', () => {
  const s = setup(); const check = s.window.NexusWorkerHandoff.isCurrent;
  for (const scriptURL of ['https://evil.test/1k123.js?build=new', 'https://nexus.test/other.js?build=new', 'https://nexus.test/1k123.js?build=old']) {
    assert.equal(check({ scriptURL }, 'new'), false);
  }
});
test('CDN SVG hydration uses its injected repository root instead of the SVG directory', () => {
  const s = setup('new', null);
  const repo = '/gh/ejgavin/Nexus@abc123/';
  s.window.NEXUS_BASE = repo;
  s.window.location = new URL('https://nexus.test' + repo + 'nexus-svg-cdn-experimental/embed.svg');
  s.active.scriptURL = 'https://nexus.test' + repo + '1k123.js?build=new';
  const handoff = s.window.NexusWorkerHandoff;
  assert.equal(handoff.isCurrent(s.active, 'new'), true);
  assert.equal(handoff.proxyScope('new'), repo + 'math/_new/');
  assert.equal(handoff.embedScope(), repo + 'embed.html');
});
function workerContext() {
  const self = new EventTarget(); self.location = new URL('https://nexus.test/1k123.js?build=new'); self.registration = { waiting: null };
  let skipped = 0, claimed = 0;
  self.skipWaiting = async () => { skipped++; };
  self.clients = { claim: async () => { claimed++; } };
  vm.runInNewContext(lifecycle, { self, URL, Response, ReadableStream, Set });
  const emit = async (type, data, source = { url: 'https://nexus.test/embed.html', postMessage() {} }) => {
    const promises = []; const event = new Event(type);
    Object.assign(event, { data, source, waitUntil(promise) { promises.push(promise); } });
    self.dispatchEvent(event); await Promise.all(promises);
  };
  return { self, emit, counts: () => ({ skipped, claimed }) };
}
test('worker lifecycle is available before Scramjet imports and ignores later patched globals', async () => {
  const s = workerContext();
  s.self.skipWaiting = s.self.clients.claim = () => { throw new Error('patched late'); };
  await s.emit('install'); await s.emit('activate');
  await s.emit('message', { type: 'nexus-worker-activate', build: 'new' });
  await s.emit('message', { type: 'nexus-worker-claim', build: 'new' });
  assert.deepEqual(s.counts(), { skipped: 2, claimed: 2 });
});
test('worker rejects lifecycle commands for another build or another origin', async () => {
  const s = workerContext();
  await s.emit('message', { type: 'nexus-worker-activate', build: 'old' });
  await s.emit('message', { type: 'nexus-worker-activate', build: 'new' }, { url: 'https://evil.test/' });
  await s.emit('message', { type: 'nexus-worker-claim', build: 'new' }, null);
  assert.deepEqual(s.counts(), { skipped: 0, claimed: 0 });
});
test('normal streamed bytes and response headers survive lifecycle tracking', async () => {
  const s = workerContext(); let response;
  const event = new Event('fetch'); event.respondWith = promise => { response = promise; };
  s.self.dispatchEvent(event);
  event.respondWith(Promise.resolve(new Response(new Uint8Array([1, 2, 255]), { status: 206, headers: { 'Content-Range': 'bytes 0-2/3' } })));
  const received = await response;
  assert.equal(received.status, 206); assert.equal(received.headers.get('Content-Range'), 'bytes 0-2/3');
  assert.deepEqual([...new Uint8Array(await received.arrayBuffer())], [1, 2, 255]);
});
test('only a verified waiting upgrade can finish an old worker stream', async () => {
  const s = workerContext(); let response, cancelled = false;
  const input = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([9])); }, cancel() { cancelled = true; } });
  const event = new Event('fetch'); event.respondWith = promise => { response = promise; }; s.self.dispatchEvent(event);
  event.respondWith(new Response(input)); const reader = (await response).body.getReader();
  assert.deepEqual([...((await reader.read()).value)], [9]);
  await s.emit('message', { type: 'nexus-worker-retire', build: 'next' }); assert.equal(cancelled, false);
  s.self.registration.waiting = { scriptURL: 'https://nexus.test/1k123.js?build=next' };
  await s.emit('message', { type: 'nexus-worker-retire', build: 'next' });
  assert.equal((await reader.read()).done, true); assert.equal(cancelled, true);
});
test('retirement releases a response that never produced headers, without leaving respondWith pending', async () => {
  const s = workerContext(); let response;
  const event = new Event('fetch'); event.respondWith = promise => { response = promise; }; s.self.dispatchEvent(event);
  event.respondWith(new Promise(() => {}));
  s.self.registration.waiting = { scriptURL: 'https://nexus.test/1k123.js?build=next' };
  await s.emit('message', { type: 'nexus-worker-retire', build: 'next' });
  assert.equal((await response).status, 503);
});
test('stream-held legacy root recovers with exact embed and proxy scopes, without unregistering', async () => {
  const s = setup(); s.registration.scope = 'https://nexus.test/'; s.container.getRegistration = async () => null;
  const registered = [];
  s.container.register = async (script, options) => {
    registered.push(options.scope);
    const registration = new EventTarget(); registration.active = new Target('new');
    registration.scope = new URL(options.scope, s.window.location).href;
    return registration;
  };
  const recovered = await s.window.NexusWorkerHandoff.prepare(s.registration, 'new', { timeoutMs: 50 });
  assert.deepEqual(registered, ['/math/_new/', '/embed.html']); assert.equal(recovered.scope, 'https://nexus.test/embed.html');
});
test('current recovery workers are reused without registering again', async () => {
  const s = setup();
  const registrations = new Map(['/math/_new/', '/embed.html'].map(scope => {
    const registration = new EventTarget();
    registration.scope = new URL(scope, s.window.location).href;
    registration.active = new Target('new');
    return [scope, registration];
  }));
  s.container.getRegistration = async scope => registrations.get(scope);
  s.container.register = () => { throw new Error('unexpected repeated registration'); };
  const recovered = await s.window.NexusWorkerHandoff.recover('new');
  assert.equal(recovered, registrations.get('/embed.html'));
  assert.equal(s.timers.size, 0);
});
test('root activation timeout recovers even when the replacement never reaches waiting', async () => {
  const s = setup('old', null);
  s.registration.scope = 'https://nexus.test/';
  s.registration.installing = new Target('new', 'installing');
  s.container.getRegistration = async () => null;
  const scopes = [];
  s.container.register = async (script, options) => {
    scopes.push(options.scope);
    const registration = new EventTarget();
    Object.assign(registration, { scope: new URL(options.scope, s.window.location).href, active: new Target('new') });
    return registration;
  };
  const recovered = await s.window.NexusWorkerHandoff.prepare(s.registration, 'new', { timeoutMs: 30 });
  assert.equal(recovered.scope, 'https://nexus.test/embed.html');
  assert.deepEqual(scopes, ['/math/_new/', '/embed.html']);
  assert.equal(s.registration.updates, 0);
  assert.equal(s.timers.size, 0);
});
test('hung recovery lookup does not hold up registration indefinitely', async () => {
  const s = setup();
  s.container.getRegistration = () => new Promise(() => {});
  const registered = [];
  s.container.register = async (script, options) => {
    registered.push(options.scope);
    const registration = new EventTarget();
    registration.scope = new URL(options.scope, s.window.location).href;
    registration.active = new Target('new');
    return registration;
  };
  await s.window.NexusWorkerHandoff.recover('new');
  assert.deepEqual(registered, ['/math/_new/', '/embed.html']);
  assert.equal(s.timers.size, 0);
});
test('embed registration lookup uses the effective scope, including recovered installs', () => {
  const html = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
  const attempt = html.slice(html.indexOf('function registerServiceWorkerAttempt('), html.indexOf('async function registerServiceWorkerWithRecovery('));
  assert.match(attempt, /NexusWorkerHandoff\.embedScope\(\)/);
  assert.match(attempt, /getRegistration\(lookupScope\)/);
  assert.doesNotMatch(attempt, /getRegistration\('\/'\)/);
});
test('extensionless direct embeds recover a worker whose scope actually covers the displayed URL', async () => {
  for (const pathname of ['/embed', '/embed/']) {
    const s = setup();
    s.window.location = new URL('https://nexus.test' + pathname + '?codec=nx1&restrict=b64#target');
    s.container.getRegistration = async () => null;
    const scopes = [];
    s.container.register = async (script, options) => {
      scopes.push(options.scope);
      const registration = new EventTarget();
      const active = new Target('new');
      Object.assign(registration, { scope: new URL(options.scope, s.window.location).href, active });
      active.receive = data => {
        if (data.type === 'nexus-worker-claim') {
          assert.ok(s.window.location.href.startsWith(registration.scope));
          s.container.controller = active;
          queueMicrotask(() => s.container.dispatchEvent(new Event('controllerchange')));
        }
      };
      return registration;
    };
    const recovered = await s.window.NexusWorkerHandoff.recover('new');
    assert.deepEqual(scopes, ['/math/_new/', '/embed']);
    assert.equal(recovered.scope, 'https://nexus.test/embed');
    await s.window.NexusWorkerHandoff.wait(recovered, 'new', { timeoutMs: 100 });
    assert.equal(s.container.controller, recovered.active);
    assert.equal(s.timers.size, 0);
  }
});
test('stuck /math/ recovery cannot block a current embed or a healthy root worker', async () => {
  const s = setup('new', null); s.registration.scope = 'https://nexus.test/';
  const stale = new EventTarget();
  Object.assign(stale, { scope: 'https://nexus.test/math/', active: new Target('old'), waiting: new Target('new', 'installed') });
  const embed = new EventTarget();
  Object.assign(embed, { scope: 'https://nexus.test/embed.html', active: new Target('new') });
  s.container.getRegistration = async scope => scope === '/embed.html' ? embed : stale;
  const registered = [];
  s.container.register = async (script, options) => {
    registered.push(options.scope);
    const current = new EventTarget();
    Object.assign(current, { scope: new URL(options.scope, s.window.location).href, active: new Target('new') });
    return current;
  };
  assert.equal(await s.window.NexusWorkerHandoff.prepare(s.registration, 'new'), embed);
  assert.deepEqual(registered, ['/math/_new/']);
  assert.equal(stale.active.state, 'activated');
  assert.equal(stale.waiting.state, 'installed');
  assert.equal(stale.active.messages.length, 0);
  assert.equal(s.timers.size, 0);
});
test('page engine, worker URL repair and registration agree on the deployment route', () => {
  const context = {
    self: { location: new URL('https://cdn.jsdelivr.net/gh/ejgavin/Nexus@latest/config.js') },
    URL,
    navigator: { userAgent: 'Chrome' },
  };
  vm.runInNewContext(readFileSync(new URL('../config.js', import.meta.url), 'utf8'), context);
  const s = setup();
  assert.equal(context.self.__scramjet$config.prefix, '/gh/ejgavin/Nexus@latest/math/_nexus-v158/');
  assert.match(workerSource, /var _pref = self\.__nexusProxyPrefix;/);
  const html = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
  assert.match(html, /var SJ_CONFIG = \{\s*prefix: self\.__nexusProxyPrefix,/);
  assert.match(html, /var NEXUS_BASE = window\.__NEXUS_SVG_BASE \|\| new URL\('\.\/', location\.href\)\.pathname;/);
  assert.match(html, /if \(window\.__NEXUS_SVG_HYDRATED\) loadFromHash\(\);/);
  assert.match(html, /registerServiceWorkerAttempt\(NEXUS_BASE \+ '1k123\.js\?build=nexus-v158'/);
});
test('native gateway passthrough is limited to configured transport paths; destination requests still get rewritten', () => {
  const start = workerSource.indexOf('function isNexusTransportRequest(url)');
  const scope = { URL, _CONFIG: { bareurl: 'https://gateway.test/api/bare/', bridgeurl: 'https://gateway.test/api/wsbridge/', ssebridgeurl: 'https://gateway.test/api/ssebridge/', pollbridgeurl: 'https://gateway.test/api/pollbridge/', ssereplacementurl: 'https://gateway.test/api/ssereplacement/' } };
  vm.runInNewContext(workerSource.slice(start, workerSource.indexOf("self.addEventListener('fetch'", start)), scope);
  for (const path of ['/api/bare/v3/', '/api/pollbridge/events/id', '/api/nexus-secure/request']) assert.equal(scope.isNexusTransportRequest(new URL('https://gateway.test' + path)), true);
  for (const url of ['https://destination.test/api/pollbridge/events/id', 'https://gateway.test/assets/font.woff', 'https://nexus.test/math/https%3A%2F%2Fdestination.test']) assert.equal(scope.isNexusTransportRequest(new URL(url)), false);
});
test('workspace and direct embeds share the handoff, with old-worker-safe asset loading', () => {
  for (const file of ['index.html', 'embed.html']) {
    const html = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    assert.match(html, /nexus-worker-handoff\.js\?build=nexus-v158&nexusasset=1/);
    assert.match(html, /NexusWorkerHandoff\.(?:prepare|wait)\(/);
    assert.doesNotMatch(html, /Close all Nexus tabs/);
  }
});
