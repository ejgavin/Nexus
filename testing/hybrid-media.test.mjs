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

test('script fallback survives the former five-second cutoff', async () => {
  const hybrid = transport();
  assert.equal(hybrid.bridgeTimeoutMs, 30000);
  hybrid.bare.request = async () => { throw new Error('Bare unavailable'); };
  hybrid.bridge.request = async (remote, method, body, headers, signal) => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 5100);
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
    return { status: 200, headers: { 'content-type': 'application/javascript' }, body: null };
  };
  assert.equal((await hybrid.request(new URL('https://site.example/chunk.js'), 'GET', null, {}, null)).status, 200);
});

test('a full media queue cannot hold up Cinecat JavaScript imports', async () => {
  const hybrid = transport();
  hybrid.mediaScheduler.acquire = async () => { throw new Error('script entered media queue'); };
  let calls = 0;
  hybrid.bare.request = async () => { calls++; return { status: 200, headers: { 'content-type': 'application/javascript' }, body: new Uint8Array([1]) }; };
  const urls = Array.from({ length: 20 }, (_, i) => new URL('https://beta.cinecat.eu/_app/immutable/chunks/bundle-' + i + '.js'));
  const results = await Promise.all(urls.map(url => hybrid.request(url, 'GET', null, {}, null)));
  assert.equal(calls, 20);
  assert.ok(results.every(result => result.status === 200));
});
test('gateway overload never replays through the same gateway HTTP bridge', async () => {
  const hybrid = transport(); let bridgeCalls = 0;
  hybrid.bare.request = async () => { throw Object.assign(new Error('busy'), { code: 'NEXUS_TRANSPORT_BUSY' }); };
  hybrid.bridge.request = async () => { bridgeCalls++; };
  await assert.rejects(hybrid.request(new URL('https://site.test/app.js'), 'GET', null, {}, null), { code: 'NEXUS_TRANSPORT_BUSY' });
  assert.equal(bridgeCalls, 0);
});

test('an unrelated origin cooldown cannot force startup scripts into buffered bridge', async () => {
  const hybrid = transport(); hybrid.bareOriginRetryAt.set('https://beta.cinecat.eu', Date.now() + 5000);
  let calls = 0;
  hybrid.bare.request = async () => { calls++; return { status: 200, headers: {}, body: null }; };
  hybrid.bridge.request = async () => { throw new Error('script forced onto bridge'); };
  await hybrid.request(new URL('https://beta.cinecat.eu/_app/immutable/chunks/abcdefgh.js'), 'GET', null, {}, null);
  assert.equal(calls, 1);
});

test('a second 54-module Cinecat navigation needs no repeat upstream script transfers', async () => {
  const hybrid = transport(); let calls = 0;
  hybrid.bare.request = async () => {
    calls++;
    return { status: 200, headers: { 'content-type': 'application/javascript', 'cache-control': 'public, max-age=604800, immutable' }, body: new Response('export default 42').body };
  };
  const urls = Array.from({ length: 54 }, (_, i) => new URL('https://beta.cinecat.eu/_app/immutable/chunks/bundle' + i + '.js'));
  for (let round = 0; round < 2; round++) await Promise.all(urls.map(async url => {
    const response = await hybrid.request(url, 'GET', null, {}, null);
    assert.equal(await new Response(response.body).text(), 'export default 42');
  }));
  assert.equal(calls, 54);
});
test('overlapping preload/import pairs need only one upstream download per public module', async () => {
  const hybrid = transport(); let calls = 0;
  hybrid.bare.request = async () => {
    calls++;
    return { status: 200, headers: { 'content-type': 'application/javascript', 'cache-control': 'public, max-age=3600' }, body: new Response('export default 42').body };
  };
  const urls = Array.from({ length: 54 }, (_, i) => new URL('https://beta.cinecat.eu/_app/immutable/chunks/module' + i + '.js'));
  await Promise.all(urls.flatMap(url => [url, url]).map(async url => {
    const r = await hybrid.request(url, 'GET', null, {}, null);
    assert.equal(await new Response(r.body).text(), 'export default 42');
  }));
  assert.equal(calls, 54);
});

test('extensionless media avoids JSON cooldown fallback and holds a slot until consumed', async () => {
  const hybrid = transport();
  hybrid.mediaScheduler.limit = 1;
  hybrid.bareOriginRetryAt.set('https://justice.aether.ist', Date.now() + 5000);
  let calls = 0;
  hybrid.bridge.request = async () => { throw new Error('media must stay on Bare'); };
  hybrid.bare.request = async () => {
    calls++;
    return { status: 200, headers: { 'content-type': 'video/mp2t' },
      body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2])); c.close(); } }) };
  };
  const first = await hybrid.request(new URL('https://justice.aether.ist/media?id=one'), 'GET', null, {}, null);
  const second = hybrid.request(new URL('https://justice.aether.ist/media?id=two'), 'GET', null, {}, null);
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.deepEqual([...new Uint8Array(await new Response(first.body).arrayBuffer())], [1, 2]);
  const response = await second;
  assert.equal(calls, 2);
  await response.body.cancel();
  assert.equal(hybrid.mediaScheduler.origins.get('https://justice.aether.ist').active, 0);
});

test('media 429 retains status, headers and body with no automatic retry or bridge replay', async () => {
  const hybrid = transport();
  let calls = 0;
  hybrid.bare.request = async () => {
    calls++;
    return { status: 429, headers: { 'retry-after': '2' }, body: new Uint8Array([7]) };
  };
  hybrid.bridge.request = async () => { throw new Error('do not evade upstream rate limits'); };
  const response = await hybrid.request(new URL('https://justice.aether.ist/media?token=secret'), 'GET', null, {}, null);
  assert.equal(response.status, 429);
  assert.equal(response.headers['retry-after'], '2');
  assert.deepEqual([...response.body], [7]);
  assert.equal(calls, 1);
  const state = hybrid.mediaScheduler.origins.get('https://justice.aether.ist');
  assert.equal(state.active, 0);
  assert.ok(state.until > Date.now());
});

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
