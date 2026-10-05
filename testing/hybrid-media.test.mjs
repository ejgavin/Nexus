import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import HybridTransport from '../hybrid/index.mjs';
import { requestLooksLikeSse } from '../httpbridge/index.mjs';

// Diagnostics are not under test; avoid keeping the Node test process alive.
const originalBroadcastChannel = globalThis.BroadcastChannel;
globalThis.BroadcastChannel = class { postMessage() {} };
after(() => { globalThis.BroadcastChannel = originalBroadcastChannel; });

function transport() {
  return new HybridTransport('', 'https://bare.example/api/bare/', 'https://bare.example/api/wsbridge/', '', '', 'bare-first');
}

test('destination DNS failures do not replay or disable healthy Bare origins', async () => {
  const hybrid = transport();
  let bridgeCalls = 0;
  hybrid.bare.request = async remote => {
    if (remote.hostname === 'missing.example') throw new Error('The specified host could not be resolved.');
    return { status: 200, headers: {}, body: null };
  };
  hybrid.bridge.request = async () => { bridgeCalls++; throw new Error('unnecessary bridge'); };
  await assert.rejects(hybrid.request(new URL('https://missing.example/api'), 'GET', null, {}, null), /could not be resolved/);
  assert.equal((await hybrid.request(new URL('https://healthy.example/style.css'), 'GET', null, {}, null)).status, 200);
  assert.equal(bridgeCalls, 0);
  assert.equal(hybrid.bareUnavailable, false);
});

test('network cooldown is scoped to the failing origin and success clears it', async () => {
  const hybrid = transport();
  let fail = true, bridgeCalls = 0;
  hybrid.bare.request = async remote => {
    if (fail && remote.hostname === 'flaky.example') throw new TypeError('Failed to fetch');
    return { status: 200, headers: {}, body: null };
  };
  hybrid.bridge.request = async () => { bridgeCalls++; return { status: 200, headers: {}, body: null }; };
  await hybrid.request(new URL('https://flaky.example/api'), 'GET', null, {}, null);
  await hybrid.request(new URL('https://healthy.example/app.js'), 'GET', null, {}, null);
  assert.equal(bridgeCalls, 1);
  await hybrid.request(new URL('https://flaky.example/api2'), 'GET', null, {}, null);
  assert.equal(bridgeCalls, 2);
  fail = false;
  hybrid.bareOriginRetryAt.set('https://flaky.example', 0);
  await hybrid.request(new URL('https://flaky.example/api3'), 'GET', null, {}, null);
  assert.equal(hybrid.bareOriginRetryAt.has('https://flaky.example'), false);
});

test('repeated dead-provider lookups fail fast, then retry after the short DNS cooldown', async () => {
  const hybrid = transport(); let calls = 0;
  hybrid.bare.request = async () => { calls++; throw new Error('The specified host could not be resolved.'); };
  const url = new URL('https://missing.example/api');
  await assert.rejects(hybrid.request(url, 'GET', null, {}, null), /could not be resolved/);
  await assert.rejects(hybrid.request(url, 'GET', null, {}, null), /could not be resolved/);
  assert.equal(calls, 1);
  hybrid.destinationDnsFailures.get(url.hostname).until = 0;
  await assert.rejects(hybrid.request(url, 'GET', null, {}, null), /could not be resolved/);
  assert.equal(calls, 2);
});

test('buffered track fallback survives the shorter page deadline', async () => {
  const hybrid = transport();
  hybrid.bridgeTimeoutMs = 5;
  hybrid.mediaBridgeTimeoutMs = 500;
  hybrid.bare.request = async () => { throw new Error('Bare unavailable'); };
  hybrid.bridge.request = async (remote, method, body, headers, signal) => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 25);
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, {once:true});
    });
    return {status:206,body:null,headers:{}};
  };
  const response = await hybrid.request(new URL('https://tracks.monochrome.st/track/123'), 'GET', null, {}, null);
  assert.equal(response.status,206);
});

test('user cancellation still aborts a buffered media fallback immediately', async () => {
  const hybrid = transport(), controller = new AbortController();
  hybrid.bare.request = async () => { throw new Error('Bare unavailable'); };
  hybrid.bridge.request = async (remote, method, body, headers, signal) => {
    return new Promise((resolve,reject) => {
      signal.addEventListener('abort',()=>reject(new DOMException('cancelled','AbortError')),{once:true});
      controller.abort();
    });
  };
  await assert.rejects(hybrid.request(new URL('https://tracks.monochrome.st/track/123'),'GET',null,{},controller.signal),{name:'AbortError'});
});

test('an upstream 429 challenge stays on Bare without replaying its request', async () => {
  const hybrid = transport();
  const challenge = {
    status: 429, body: null,
    headers: { 'x-vercel-mitigated': 'challenge', 'set-cookie': 'challenge=session; Path=/' },
  };
  hybrid.bare.request = async () => challenge;
  hybrid.bridge.request = async () => { throw new Error('upstream challenge must not be replayed'); };
  const response = await hybrid.request(new URL('https://site.example/'), 'GET', null, {}, null);
  assert.equal(response, challenge);
  assert.equal(hybrid.bareUnavailable, false);
});

test('SSE detection does not divert event-named media to the polling bridge', () => {
  assert.equal(requestLooksLikeSse(new URL('https://r2.thesportsdb.com/images/media/event/thumb/photo.jpg'), {}), false);
  assert.equal(requestLooksLikeSse(new URL('https://example.com/events'), { Accept: 'text/event-stream' }), true);
  assert.equal(requestLooksLikeSse(new URL('https://example.com/events'), {}), true);
});

test('a failed bridge fallback does not retry itself or disable Bare', async () => {
  const hybrid = transport();
  let bridgeCalls = 0;
  hybrid.bare.request = async () => ({ status: 500, body: null, headers: {} });
  hybrid.bridge.request = async () => {
    bridgeCalls++;
    throw new Error('bridge unavailable');
  };

  await assert.rejects(
    hybrid.request(new URL('https://api.example/metadata'), 'GET', null, {}, null),
    /bridge unavailable/,
  );
  assert.equal(bridgeCalls, 1);
  assert.equal(hybrid.bareUnavailable, false);
});

test('a media request probes Bare even during an unrelated request cooldown', async () => {
  const hybrid = transport();
  hybrid.bareUnavailable = true;
  hybrid.bareRetryAt = Date.now() + 10_000;
  let bareCalls = 0;
  hybrid.bare.request = async () => {
    bareCalls++;
    return { status: 206, body: null, headers: { 'content-range': 'bytes 0-1023/26065851' } };
  };
  hybrid.bridge.request = async () => { throw new Error('media should stay on Bare'); };

  const response = await hybrid.request(
    new URL('https://tracks.monochrome.st/track/241493913922932736'),
    'GET', null, {}, null,
  );
  assert.equal(response.status, 206);
  assert.equal(bareCalls, 1);
  assert.equal(hybrid.bareUnavailable, false);
});

test('non-media requests still honor the Bare cooldown', async () => {
  const hybrid = transport();
  hybrid.bareUnavailable = true;
  hybrid.bareRetryAt = Date.now() + 10_000;
  hybrid.bare.request = async () => { throw new Error('Bare should stay in cooldown'); };
  hybrid.bridge.request = async () => ({ status: 200, body: null, headers: {} });

  const response = await hybrid.request(new URL('https://api.example/metadata'), 'GET', null, {}, null);
  assert.equal(response.status, 200);
});

test('a cancelled Bare request does not trigger a bridge retry', async () => {
  const hybrid = transport();
  const controller = new AbortController();
  hybrid.bare.request = async () => {
    controller.abort();
    throw new DOMException('cancelled', 'AbortError');
  };
  hybrid.bridge.request = async () => { throw new Error('bridge should not run'); };

  await assert.rejects(
    hybrid.request(new URL('https://tracks.monochrome.st/track/1'), 'GET', null, {}, controller.signal),
    { name: 'AbortError' },
  );
  assert.equal(hybrid.bareUnavailable, false);
});

test('failed Bare response releases its stream before bridge fallback', async () => {
  const hybrid = transport();
  let cancelled = false;
  hybrid.bare.request = async () => ({ status: 502, headers: {},
    body: new ReadableStream({ cancel() { cancelled = true; } }) });
  hybrid.bridge.request = async () => {
    assert.equal(cancelled, true);
    return { status: 200, body: null, headers: {} };
  };
  assert.equal((await hybrid.request(new URL('https://example.com/api'), 'GET', null, {}, null)).status, 200);
});
