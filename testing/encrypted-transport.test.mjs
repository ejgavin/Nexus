import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { webcrypto, generateKeyPairSync, privateDecrypt, createDecipheriv, createHash, constants } from 'node:crypto';
import { createServer } from 'node:http';
import { createEncryptedFetch, sealRequest } from '../transport-security/index.mjs';

const origin = 'https://sparkly-bunny-a6142a.netlify.app';
const pair = generateKeyPairSync('rsa', { modulusLength: 3072 });
const spki = pair.publicKey.export({ type: 'spki', format: 'der' });
const kid = createHash('sha256').update(spki).digest('base64url');
const info = { v: 1, spki: spki.toString('base64'), kid, time: Date.now() };
const key = await webcrypto.subtle.importKey('spki', spki, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
const keyInfo = { key, kid, offset: 0 };
function decode(envelope) {
  const secret = privateDecrypt({ key: pair.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(envelope.key, 'base64'));
  const bytes = Buffer.from(envelope.data, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', secret, Buffer.from(envelope.iv, 'base64'));
  decipher.setAAD(Buffer.from(`nexus-request-v1:${envelope.kid}`));
  decipher.setAuthTag(bytes.subarray(-16));
  const plain = Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]);
  return JSON.parse(plain.subarray(4, 4 + plain.readUInt32BE(0)).toString());
}
test('wire envelope hides URL, headers and binary body; response remains streaming', async () => {
  const calls = [];
  const fetcher = createEncryptedFetch(async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/key')) return Response.json({ ...info, time: Date.now() });
    const payload = decode(JSON.parse(init.body));
    assert.equal(payload.method, 'PUT');
    assert.equal(payload.origin, origin);
    assert.equal(payload.path, '/api/bare/v3/?nexus=stream');
    assert.equal(payload.headers['x-bare-url'], 'https://destination.test/private?q=hello');
    assert.deepEqual([...Buffer.from(payload.body, 'base64')], [0, 1, 255]);
    return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([9, 8])); } }), { headers: { 'x-nexus-sealed': '1', 'x-bare-status': '206', 'content-type': 'application/octet-stream' } });
  }, { enabled: true, clientOrigin: origin });
  const response = await fetcher('https://wire.test/api/bare/v3/?nexus=stream', { method: 'PUT', headers: { 'X-Bare-URL': 'https://destination.test/private?q=hello', 'X-Bare-Headers': '{"Cookie":"secret"}' }, body: new Uint8Array([0, 1, 255]) });
  const outer = calls.at(-1);
  assert.equal(outer.url, 'https://wire.test/api/nexus-secure/request');
  assert.ok(!outer.init.body.includes('destination.test'));
  assert.ok(!outer.init.body.includes('secret'));
  assert.deepEqual(outer.init.headers, { 'Content-Type': 'application/json' });
  assert.equal(outer.init.cache, 'default');
  assert.equal(response.headers.get('x-bare-status'), '206');
  const reader = response.body.getReader();
  assert.deepEqual([...((await reader.read()).value)], [9, 8]);
  await reader.cancel();
});
test('explicit gateway overload retries safely with a fresh envelope and no key reload', async () => {
  let keys = 0, requests = 0; const nonces = [];
  const fetcher = createEncryptedFetch(async (url, init) => {
    if (url.endsWith('/key')) { keys++; return Response.json({ ...info, time: Date.now() }); }
    nonces.push(decode(JSON.parse(init.body)).nonce);
    if (++requests === 1) return Response.json({ error: 'busy' }, { status: 429, headers: { 'x-nexus-sealed': '1', 'x-nexus-sealed-error': 'busy' } });
    return new Response('ok', { headers: { 'x-nexus-sealed': '1' } });
  }, { enabled: true, clientOrigin: origin });
  assert.equal(await (await fetcher('https://busy-wire.test/api/bare/v3/')).text(), 'ok');
  assert.equal(keys, 1); assert.equal(requests, 2); assert.notEqual(nonces[0], nonces[1]);
});
test('each seal uses a fresh key, IV and nonce; ciphertext modification fails authentication', async () => {
  const input = { origin, method: 'GET', path: '/api/pollbridge/poll/test?after=0', headers: {}, body: '' };
  const a = await sealRequest(input, keyInfo), b = await sealRequest(input, keyInfo);
  assert.notEqual(a.key, b.key); assert.notEqual(a.iv, b.iv); assert.notEqual(a.data, b.data);
  assert.notEqual(decode(a).nonce, decode(b).nonce);
  const bytes = Buffer.from(a.data, 'base64'); bytes[20] ^= 1;
  assert.throws(() => decode({ ...a, data: bytes.toString('base64') }));
});
test('key failure and missing acknowledgment never send plaintext or retry an upstream operation', async () => {
  let calls = 0;
  const fail = createEncryptedFetch(async () => { calls++; return new Response('', { status: 404 }); }, { enabled: true, clientOrigin: origin });
  await assert.rejects(fail('https://unavailable.test/api/bare/v3/'), /deploy the updated backend/);
  assert.equal(calls, 1);
  let requests = 0;
  const missing = createEncryptedFetch(async url => {
    if (url.endsWith('/key')) return Response.json({ ...info, time: Date.now() });
    requests++; return new Response('plaintext');
  }, { enabled: true, clientOrigin: origin });
  await assert.rejects(missing('https://ack.test/api/wsbridge/open', { method: 'POST', body: '{}' }), /did not confirm/);
  assert.equal(requests, 1);
});
test('unsupported routes, insecure remote origins, aborted requests and oversized bodies are rejected', async () => {
  let calls = 0;
  const fetcher = createEncryptedFetch(async () => { calls++; throw new Error('should not fetch'); }, { enabled: true, clientOrigin: origin });
  await assert.rejects(fetcher('https://backend.test/private-admin'), /unsupported/);
  await assert.rejects(fetcher('http://backend.test/api/bare/v3/'), /requires HTTPS/);
  await assert.rejects(fetcher('https://backend.test/api/bare/v3/', { signal: AbortSignal.abort() }));
  await assert.rejects(fetcher('https://backend.test/api/bare/v3/', { method: 'POST', body: new Uint8Array(2 * 1024 * 1024 + 1) }), /exceeds/);
  assert.equal(calls, 0);
});
test('parallel requests share public-key loading; stale keys refresh only once before forwarding', async () => {
  let keyLoads = 0, requests = 0;
  const fetcher = createEncryptedFetch(async (url, init) => {
    if (url.endsWith('/key')) { keyLoads++; return Response.json({ ...info, time: Date.now() }); }
    decode(JSON.parse(init.body)); requests++;
    return new Response('', { headers: { 'x-nexus-sealed': '1' } });
  }, { enabled: true, clientOrigin: origin });
  await Promise.all(Array.from({ length: 25 }, () => fetcher('https://parallel.test/api/pollbridge/poll/test')));
  assert.equal(keyLoads, 1); assert.equal(requests, 25);
  keyLoads = 0; requests = 0;
  const rotated = createEncryptedFetch(async url => {
    if (url.endsWith('/key')) { keyLoads++; return Response.json({ ...info, time: Date.now() }); }
    return new Response('', { status: ++requests === 1 ? 409 : 200, headers: { 'x-nexus-sealed': '1', ...(requests === 1 ? { 'x-nexus-sealed-error': 'stale-key' } : {}) } });
  }, { enabled: true, clientOrigin: origin });
  await rotated('https://rotation.test/api/wsbridge/request', { method: 'POST', body: '{}' });
  assert.equal(keyLoads, 2); assert.equal(requests, 2);
});

const backendPath = process.env.NEXUS_BACKEND_PATH;
test('backend integration: replay, expiry, CORS, concurrent copies, real Bare/bridge and streaming', { skip: !backendPath }, async () => {
  const require = createRequire(import.meta.url);
  const { createSecureTransport } = require(`${backendPath}/secure-transport.js`);
  const bare = require(`${backendPath}/bare.js`);
  const bareInstance = bare.getBare();
  const originalFilter = bareInstance.options.filterRemote;
  let clock = Date.now();
  const transport = createSecureTransport({ privateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), now: () => clock, origins: [origin] });
  const input = { origin, method: 'POST', path: '/api/wsbridge/request', headers: { 'content-type': 'application/json' }, body: Buffer.from('{"url":"https://example.test"}').toString('base64') };
  const env = await sealRequest(input, keyInfo);
  const decoded = await transport.decrypt(env, origin);
  assert.equal(decoded.method, 'POST');
  await assert.rejects(transport.decrypt(env, origin), e => e.code === 'replay');
  await assert.rejects(transport.decrypt(env, 'https://other.test'), e => e.code === 'invalid');
  const parallel = await sealRequest(input, keyInfo);
  const results = await Promise.allSettled([transport.decrypt(parallel, origin), transport.decrypt(parallel, origin)]);
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  const old = await sealRequest(input, keyInfo); clock += 120000;
  await assert.rejects(transport.decrypt(old, origin), e => e.code === 'invalid'); clock = Date.now();
  for (const change of [{ path: '/api/bare/../../admin' }, { headers: { host: 'evil' } }, { headers: { 'x-bare-url': 'abc\r\nInjected: true' } }]) {
    await assert.rejects(transport.decrypt(await sealRequest({ ...input, ...change }, keyInfo), origin));
  }
  const upstreamCalls = [];
  let releaseFirstMedia, releaseFinalMedia;
  const upstream = createServer((req, res) => {
    let chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      upstreamCalls.push({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks) });
      if (req.url === '/header-first') {
        res.writeHead(200, { 'Content-Type': 'audio/flac', 'Content-Length': '6', ETag: '"track"' });
        res.flushHeaders();
        releaseFirstMedia = () => { res.write('abc'); releaseFinalMedia = () => res.end('def'); };
      }
      else if (req.url === '/range') { res.writeHead(206, { 'Content-Range': 'bytes 1-3/5', 'Content-Type': 'audio/flac' }); res.end(Buffer.from([1, 2, 3])); }
      else if (req.url === '/stream') { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); res.write('first'); }
      else { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); res.end(Buffer.concat(chunks)); }
    });
  });
  const gateway = createServer((req, res) => {
    transport.handle(req, res, (inner, output) => inner.url.startsWith('/api/bare/') ? bare(inner, output) : bare.bridgeRequest(inner, output)).catch(() => res.destroy());
  });
  const { WebSocketServer } = require(`${backendPath}/node_modules/ws`);
  const echoes = new WebSocketServer({ server: upstream });
  echoes.on('connection', socket => socket.on('message', (data, binary) => socket.send(data, { binary })));
  const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await listen(upstream); await listen(gateway);
  const target = `http://127.0.0.1:${upstream.address().port}`;
  // Test-only exception for this exact disposable upstream. Production Bare's
  // private-IP protection is unchanged and tested before the exception.
  assert.throws(() => originalFilter(new URL(target)), /Forbidden IP/);
  bareInstance.options.filterRemote = url => {
    if (url.origin === target) return;
    return originalFilter(url);
  };
  const base = `http://127.0.0.1:${gateway.address().port}`;
  const wire = [];
  const fetcher = createEncryptedFetch((url, init) => {
    wire.push({ url, body: init?.body });
    return fetch(url, { ...init, headers: { ...init?.headers, Origin: origin } });
  }, { enabled: true, clientOrigin: origin });
  try {
    const deny = await fetch(base + '/api/nexus-secure/key', { headers: { Origin: 'https://evil.test' } });
    assert.equal(deny.status, 403); assert.equal(deny.headers.get('access-control-allow-origin'), null);
    const preflight = await fetch(base + '/api/nexus-secure/request', { method: 'OPTIONS', headers: { Origin: origin } });
    assert.equal(preflight.status, 204);
    const data = new Uint8Array([0, 5, 255, 12]);
    const post = await fetcher(base + '/api/bare/v3/', { method: 'POST', headers: { 'x-bare-forward-headers': 'content-length', 'x-bare-url': target + '/upload', 'x-bare-headers': JSON.stringify({ Host: new URL(target).host, 'Content-Type': 'application/octet-stream', Referer: 'https://aether.ist/player', Origin: 'https://aether.ist' }) }, body: data });
    assert.equal(post.headers.get('x-bare-status'), '200', `outer=${post.status}, body=${post.headers.has('x-bare-status') ? '(Bare)' : await post.text()}`);
    assert.deepEqual([...new Uint8Array(await post.arrayBuffer())], [...data]);
    assert.equal(upstreamCalls.at(-1).headers.referer, 'https://aether.ist/player');
    assert.equal(upstreamCalls.at(-1).headers.origin, 'https://aether.ist');
    assert.equal(upstreamCalls.at(-1).headers['content-length'], String(data.length));
    assert.equal(upstreamCalls.at(-1).headers['transfer-encoding'], undefined);
    const range = await fetcher(base + '/api/bare/v3/?nexus=stream', { headers: { 'x-bare-url': target + '/range', 'x-bare-headers': JSON.stringify({ Host: new URL(target).host, Range: 'bytes=1-3' }) } });
    assert.equal(range.headers.get('x-bare-status'), '206');
    assert.equal(range.headers.get('cache-control'), 'no-store, no-transform');
    assert.equal(range.headers.get('content-type'), 'application/octet-stream');
    assert.equal(range.headers.get('x-accel-buffering'), 'no');
    assert.equal(JSON.parse(range.headers.get('x-bare-headers'))['Content-Type'], 'audio/flac');
    assert.deepEqual([...new Uint8Array(await range.arrayBuffer())], [1, 2, 3]);
    const earlyHeaders = await fetcher(base + '/api/bare/v3/?nexus=stream', { signal: AbortSignal.timeout(5000),
      headers: { 'x-bare-url': target + '/header-first', 'x-bare-headers': JSON.stringify({ Host: new URL(target).host }) } });
    assert.equal(earlyHeaders.headers.get('x-nexus-sealed'), '1');
    assert.equal(earlyHeaders.headers.get('cache-control'), 'no-store, no-transform');
    assert.equal(typeof releaseFirstMedia, 'function', 'headers arrive before the upstream produces body bytes');
    releaseFirstMedia();
    const mediaReader = earlyHeaders.body.getReader();
    assert.equal(Buffer.from((await mediaReader.read()).value).toString(), 'abc');
    releaseFinalMedia();
    assert.equal(Buffer.from((await mediaReader.read()).value).toString(), 'def');
    assert.equal((await mediaReader.read()).done, true);
    const bridge = await fetcher(base + '/api/wsbridge/request', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: target + '/upload', method: 'POST', body: Buffer.from('hello').toString('base64') }) });
    const result = await bridge.json(); assert.equal(result.status, 200); assert.equal(Buffer.from(result.body, 'base64').toString(), 'hello');
    const open = await fetcher(base + '/api/pollbridge/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: target.replace('http:', 'ws:') + '/echo', protocols: [], headers: {} }) });
    const session = await open.json(); assert.ok(session.id);
    const initial = await fetcher(`${base}/api/pollbridge/poll/${session.id}?after=0&timeout=1000`);
    const initialEvents = await initial.json(); assert.ok(initialEvents.events.some(event => event.event === 'open'));
    const sent = await fetcher(`${base}/api/pollbridge/send/${session.id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: 'aGVsbG8=', binary: false }) });
    assert.equal(sent.ok, true);
    const echoed = await fetcher(`${base}/api/pollbridge/poll/${session.id}?after=${initialEvents.cursor}&timeout=1000`);
    const echoedEvents = await echoed.json(); assert.ok(echoedEvents.events.some(event => event.event === 'message' && event.data.data === 'aGVsbG8='));
    const heartbeatAbort = new AbortController();
    const heartbeat = await fetcher(`${base}/api/pollbridge/events/${session.id}?heartbeat=1&after=${echoedEvents.cursor}`, { signal: heartbeatAbort.signal });
    assert.match(heartbeat.headers.get('content-type'), /application\/octet-stream/);
    const heartbeatReader = heartbeat.body.getReader();
    assert.match(new TextDecoder().decode((await heartbeatReader.read()).value), /nexus-sse-ready/);
    const binarySend = await fetcher(`${base}/api/pollbridge/send/${session.id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: 'AAH/', binary: true }) });
    assert.equal(binarySend.ok, true);
    let streamText = '';
    while (!streamText.includes('AAH/')) streamText += new TextDecoder().decode((await heartbeatReader.read()).value);
    heartbeatAbort.abort();
    const closed = await fetcher(`${base}/api/pollbridge/close/${session.id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 1000, reason: 'test finished' }) });
    assert.equal(closed.ok, true);
    const controller = new AbortController();
    const stream = await fetcher(base + '/api/bare/v3/', { signal: controller.signal, headers: { 'x-bare-url': target + '/stream', 'x-bare-headers': JSON.stringify({ Host: new URL(target).host }) } });
    const first = await stream.body.getReader().read(); assert.equal(Buffer.from(first.value).toString(), 'first'); controller.abort();
    assert.ok(wire.filter(x => !x.url.endsWith('/key')).every(x => x.url.endsWith('/api/nexus-secure/request') && !x.body.includes('/upload') && !x.body.includes('aether.ist')));
    // Same wire payload cannot repeat an operation on this instance.
    const originalWire = wire.find(x => x.body);
    const replay = await fetch(base + '/api/nexus-secure/request', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: originalWire.body });
    assert.equal(replay.status, 409);
  } finally {
    bareInstance.options.filterRemote = originalFilter;
    bareInstance.close();
    for (const socket of echoes.clients) socket.terminate();
    echoes.close();
    gateway.closeAllConnections(); upstream.closeAllConnections();
    await Promise.all([new Promise(r => gateway.close(r)), new Promise(r => upstream.close(r))]);
  }
});
