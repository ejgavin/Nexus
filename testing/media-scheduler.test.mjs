import test from 'node:test';
import assert from 'node:assert/strict';
import { MediaScheduler, isMediaSegment, releaseWithBody } from '../hybrid/media-scheduler.mjs';
import { requestLooksLikeMedia } from '../httpbridge/index.mjs';

test('query-based extensionless media is recognized without rewriting signed queries', () => {
  const url = new URL('https://justice.aether.ist/media?token=a%2Bb&url=opaque');
  const original = url.href;
  assert.equal(requestLooksLikeMedia(url, {}, 'GET'), true);
  assert.equal(isMediaSegment(url, 'GET'), true);
  assert.equal(url.href, original);
  assert.equal(isMediaSegment(new URL('https://cdn.test/movie.mp4'), 'GET'), false);
  assert.equal(isMediaSegment(new URL('https://cdn.test/index.m3u8'), 'GET'), false);
  assert.equal(isMediaSegment(url, 'POST'), false);
});

test('Cinecat/Svelte application chunks never enter the media queue', () => {
  for (const path of [
    '/_app/immutable/chunks/Co3KyjLu.js',
    '/_app/immutable/chunks/De8WpL0P.js',
    '/_app/immutable/chunks/Id_adhrM.js',
    '/_app/immutable/nodes/0.bXaQfgAy.js',
    '/chunks/module.mjs', '/chunks/styles.css', '/segments/config.json',
    '/media/player.js', '/chunks/player.js.map', '/chunks/runtime.wasm'
  ]) {
    const url = new URL(path + '?type=module', 'https://beta.cinecat.eu');
    assert.equal(isMediaSegment(url, 'GET'), false, path);
    if (!path.endsWith('.wasm')) assert.equal(requestLooksLikeMedia(url, {}, 'GET'), false, path);
  }
  for (const path of ['/chunks/video.m4s', '/segments/audio.aac', '/media', '/chunk/123']) {
    assert.equal(isMediaSegment(new URL(path + '?url=signed', 'https://cdn.test'), 'GET'), true, path);
  }
});

test('slot is held through streamed body completion, not just headers', async () => {
  const scheduler = new MediaScheduler({ limit: 1 });
  const release = await scheduler.acquire('origin');
  let ready = false;
  const next = scheduler.acquire('origin').then(value => { ready = true; return value; });
  const source = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2])); c.close(); } });
  const response = releaseWithBody({ status: 206, headers: { 'content-range': 'bytes 0-1/2' }, body: source }, release);
  await Promise.resolve();
  assert.equal(ready, false);
  assert.equal(response.headers['content-range'], 'bytes 0-1/2');
  assert.deepEqual([...new Uint8Array(await new Response(response.body).arrayBuffer())], [1, 2]);
  (await next)();
});

test('Retry-After pauses the origin queue without starting or retrying a request', async () => {
  let now = 1000, callback, scheduledWait;
  const scheduler = new MediaScheduler({ limit: 1, now: () => now,
    delay(fn, ms) { callback = fn; scheduledWait = ms; return 1; }, clear() {} });
  const release = await scheduler.acquire('origin');
  assert.equal(scheduler.rateLimited('origin', { 'retry-after': '3' }), 3000);
  release();
  let ready = false;
  const next = scheduler.acquire('origin').then(release => { ready = true; return release; });
  await Promise.resolve();
  assert.equal(ready, false);
  assert.equal(scheduledWait, 3000);
  // Other origins remain independent.
  (await scheduler.acquire('other'))();
  now += 3000;
  callback();
  (await next)();
  assert.equal(ready, true);
});

test('HTTP-date Retry-After and absent header are respected', async () => {
  const now = Date.parse('2026-10-14T12:00:00Z');
  const scheduler = new MediaScheduler({ now: () => now });
  const release = await scheduler.acquire('origin');
  assert.equal(scheduler.rateLimited('origin', { 'retry-after': 'Wed, 14 Oct 2026 12:00:10 GMT' }), 10000);
  assert.equal(scheduler.rateLimited('origin', {}), 1000);
  release();
});

test('cancelled queued requests never acquire a slot', async () => {
  const scheduler = new MediaScheduler({ limit: 1 });
  const release = await scheduler.acquire('origin');
  const abort = new AbortController();
  const waiting = scheduler.acquire('origin', abort.signal);
  abort.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  release();
  assert.equal(scheduler.origins.get('origin').active, 0);
  assert.equal(scheduler.origins.get('origin').queue.length, 0);
});

test('cancel, body error and abort all release capacity', async () => {
  for (const kind of ['cancel', 'error', 'abort']) {
    let releases = 0, cancelled = false;
    const signal = new AbortController();
    const source = new ReadableStream({
      pull(c) { if (kind === 'error') c.error(new Error('reset')); },
      cancel() { cancelled = true; },
    });
    const response = releaseWithBody({ body: source }, () => releases++, signal.signal);
    if (kind === 'cancel') await response.body.cancel();
    if (kind === 'error') await assert.rejects(response.body.getReader().read(), /reset/);
    if (kind === 'abort') { signal.abort(); await new Promise(resolve => setImmediate(resolve)); }
    assert.equal(releases, 1);
    if (kind !== 'error') assert.equal(cancelled, true);
  }
});

test('bounded scheduling preserves four-way concurrency and idempotent release', async () => {
  const scheduler = new MediaScheduler();
  const held = await Promise.all(Array.from({ length: 4 }, () => scheduler.acquire('origin')));
  let ready = false;
  const next = scheduler.acquire('origin').then(release => { ready = true; return release; });
  await Promise.resolve();
  assert.equal(ready, false);
  held[0](); held[0]();
  (await next)();
  held.slice(1).forEach(release => release());
  assert.equal(scheduler.origins.get('origin').active, 0);
});
