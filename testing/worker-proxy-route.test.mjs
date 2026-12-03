import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const helper = source.slice(source.indexOf('function routeApplicationRequest('), source.indexOf('\nasync function handleRequest('));
const handler = source.slice(source.indexOf('async function handleRequest('), source.indexOf('\nfunction loadScramjetWasmScript('));

test('CDN package assets are recognized under the package path while proxy routes stay distinct', () => {
  const start = source.indexOf('function isAppShellRequest(');
  const end = source.indexOf('\n// The page-side Scramjet bundle', start);
  const packageBase = '/gh/ejgavin/Nexus@latest/';
  const scope = vm.createContext({
    URL,
    _nexusBase: packageBase,
    _pref: packageBase + 'math/_nexus-v159/',
    self: { location: { origin: 'https://cdn.jsdelivr.net' } },
  });
  vm.runInContext(source.slice(start, end), scope);
  const isAppShell = url => scope.isAppShellRequest({}, new URL(url));
  assert.equal(isAppShell('https://cdn.jsdelivr.net/gh/ejgavin/Nexus@latest/embed.html'), true);
  assert.equal(isAppShell('https://cdn.jsdelivr.net/gh/ejgavin/Nexus@latest/q9vx/sj.all.js'), true);
  assert.equal(isAppShell('https://cdn.jsdelivr.net/gh/ejgavin/Nexus@latest/math/_nexus-v159/https%3A%2F%2Fexample.com'), false);
  assert.equal(isAppShell('https://cdn.jsdelivr.net/m4thx/worker.js'), false);
});

function setup(prefix, status = 200) {
  const current = '/math/_current/';
  const config = { prefix, files: { wasm: '/wasm', all: '/all', sync: '/sync' } };
  let nativeRequests = 0, proxyRequests = 0;
  const nativeUrls = [];
  const events = [];
  const engine = {
    config,
    route: ({ request }) => request.url.startsWith('https://nexus.test' + config.prefix),
    // As in Scramjet's loadConfig/setConfig, the internal decoder retains
    // the loaded config object. Assert it decodes the actual destination.
    async fetch({ request }) {
      proxyRequests++;
      const target = decodeURIComponent(new URL(request.url).pathname.slice(config.prefix.length));
      assert.equal(target, 'https://example.com/');
      return new Response('destination response', { status });
    },
  };
  const context = vm.createContext({
    URL, Response, _pref: current, _legacyPref: '/legacy/', _engine: engine,
    self: { location: new URL('https://nexus.test/1k123.js?build=current'), registration: { scope: 'https://nexus.test' + current } },
    configReady: value => !!value?.prefix,
    postWorkspaceEvent: value => events.push(value),
    repairRelativeApplicationRequest: async () => null,
    decodedApplicationTarget: () => null,
    unwrapAppUrl: () => null,
    rerouteCloudMoonSessionRequest: () => null,
    preserveRequestBody: async event => event,
    ensureConfig: async () => true,
    proxiedIframeReferrer: () => '',
    repairReconstructedResponse: response => response,
    fetch: async request => { nativeRequests++; nativeUrls.push(request.url); return new Response('hosting 404', { status: 404 }); },
    L: { warn() {}, err() {}, log() {} },
  });
  vm.runInContext(helper + handler, context);
  const event = { clientId: 'frame', request: new Request('https://nexus.test' + current + encodeURIComponent('https://example.com/')) };
  return { context, config, events, event, nativeUrls, counts: () => ({ nativeRequests, proxyRequests }) };
}

test('marked Nexus CDN assets pass through at the supplied repository path', async () => {
  const s = setup('/gh/ejgavin/Nexus@latest/math/_nexus-v159/');
  const assetUrl = 'https://nexus.test/gh/ejgavin/Nexus@latest/plusjakartasans-obf-mappings.json?nexusasset=1';
  s.event = { clientId: 'embed', request: new Request(assetUrl) };
  const response = await s.context.handleRequest(s.event);
  assert.equal(response.status, 404);
  assert.deepEqual(s.counts(), { nativeRequests: 1, proxyRequests: 0 });
  assert.deepEqual(s.nativeUrls, [assetUrl]);
});

test('stale persisted prefix recovers before routing instead of returning hosting 404', async () => {
  const s = setup('/math/_old/');
  const loadedConfig = s.config;
  const response = await s.context.handleRequest(s.event);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'destination response');
  assert.deepEqual(s.counts(), { nativeRequests: 0, proxyRequests: 1 });
  assert.equal(s.config, loadedConfig);
  assert.equal(s.events[0].event, 'proxy-prefix-recovered');
  await s.context.handleRequest(s.event);
  assert.equal(s.events.length, 1);
});

test('a real destination 404 is preserved without transport replay or prefix recovery', async () => {
  const s = setup('/math/_current/', 404);
  const response = await s.context.handleRequest(s.event);
  assert.equal(response.status, 404);
  assert.equal(await response.text(), 'destination response');
  assert.deepEqual(s.counts(), { nativeRequests: 0, proxyRequests: 1 });
  assert.equal(s.events.length, 1);
  assert.equal(s.events[0].event, 'proxy-engine-http-error');
  assert.equal(s.events[0].details.routeMatched, true);
  assert.equal(s.events[0].details.status, 404);
});

test('an unexpected engine route rejection cannot fall through to static hosting', async () => {
  const s = setup('/math/_current/');
  s.context._engine.route = () => false;
  assert.equal((await s.context.handleRequest(s.event)).status, 502);
  assert.deepEqual(s.counts(), { nativeRequests: 0, proxyRequests: 0 });
});

test('first iframe navigation never waits for the client its response will create', async () => {
  const s = setup('/math/_current/');
  s.event.clientId = '';
  s.event.resultingClientId = 'future-frame';
  let lookups = 0;
  s.context.self.clients = { get() { lookups++; return new Promise(() => {}); } };
  let timer;
  try {
    const response = await Promise.race([
      s.context.handleRequest(s.event),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('iframe navigation deadlocked waiting for future WindowClient')), 500); }),
    ]);
    assert.equal(response.status, 200);
    assert.equal(lookups, 0);
    assert.deepEqual(s.counts(), { nativeRequests: 0, proxyRequests: 1 });
  } finally { clearTimeout(timer); }
});
