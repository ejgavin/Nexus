import test from 'node:test';
import assert from 'node:assert/strict';
import { ScriptCache, scriptCacheKey } from '../hybrid/script-cache.mjs';
const url = new URL('https://beta.cinecat.eu/_app/immutable/chunks/abcdefgh.js');
const response = (body = 'export default 42', policy = 'public, max-age=3600, immutable') => ({ status: 200,
  headers: { 'content-type': 'application/javascript', 'cache-control': policy }, body: new Response(body).body });
const consume = async r => new Response(r.body).text();
test('overlapping requests share one transfer without coupling consumer cancellation', async () => {
  const cache = new ScriptCache(); let loads = 0;
  const load = async () => { loads++; return response(); };
  const owner = await cache.request('same', load);
  const abort = new AbortController();
  const cancelled = cache.request('same', load, abort.signal);
  const cancellation = assert.rejects(cancelled, { name: 'AbortError' }); abort.abort(); await cancellation;
  const follower = cache.request('same', load);
  assert.equal(await consume(owner), 'export default 42');
  assert.equal(await consume(await follower), 'export default 42');
  assert.equal(loads, 1); assert.equal(cache.pending.size, 0);
});
test('unconsumed owner cannot indefinitely stall another script request', async () => {
  const cache = new ScriptCache({ shareWaitMs: 5 }); let loads = 0;
  const load = async () => { loads++; return response(); };
  const owner = await cache.request('same', load);
  const follower = await cache.request('same', load);
  assert.equal(loads, 2);
  await owner.body.cancel(); await follower.body.cancel();
});
test('uncacheable responses are not shared and upstream failures clear pending entries', async () => {
  const cache = new ScriptCache();
  const privateReply = await cache.request('private', async () => response('secret', 'private'));
  assert.equal(cache.pending.size, 0); await privateReply.body.cancel();
  await assert.rejects(cache.request('failure', async () => { throw new Error('failed'); }), /failed/);
  assert.equal(cache.pending.size, 0);
});
test('public hashed code is cached only after complete consumption, with independent returned bytes', async () => {
  const cache = new ScriptCache(); const key = scriptCacheKey(url, 'GET', null, {});
  const r = cache.capture(key, response()); assert.equal(cache.get(key), null);
  assert.equal(await consume(r), 'export default 42');
  const a = cache.get(key), b = cache.get(key); a.body[0] = 0;
  assert.equal(await consume(b), 'export default 42');
});
test('public fingerprinted fonts and images reuse bytes, never audio/video or unversioned assets', async () => {
  const cache = new ScriptCache();
  for (const [extension, mime] of [['woff2', 'font/woff2'], ['webp', 'image/webp']]) {
    const key = scriptCacheKey(new URL('https://site.test/assets/asset.12345678.' + extension), 'GET', null, {});
    assert.ok(key);
    await consume(cache.capture(key, { status: 200, headers: { 'cache-control': 'public, max-age=3600', 'content-type': mime }, body: new Response('bytes').body }));
    assert.equal(await consume(cache.get(key)), 'bytes');
  }
  for (const path of ['/movie.12345678.mp4', '/track.12345678.flac', '/logo.png']) assert.equal(scriptCacheKey(new URL('https://site.test' + path), 'GET', null, {}), null);
});
test('private, no-store, cookies, ranges, documents and APIs never get shared', () => {
  for (const h of [{ Cookie: 'session=private' }, { Authorization: 'secret' }, { Range: 'bytes=0-5' }, { 'Cache-Control': 'no-cache' }]) assert.equal(scriptCacheKey(url, 'GET', null, h), null);
  assert.equal(scriptCacheKey(new URL('https://site.test/api/results'), 'GET', null, {}), null);
  const cache = new ScriptCache();
  for (const policy of ['private, max-age=3600', 'public, no-store, max-age=3600', 'public, max-age=0']) {
    const r = response('code', policy); assert.equal(cache.capture('x', r), r);
  }
});
test('cache is byte-bounded and evicts oldest entries; oversized and cancelled bodies are not retained', async () => {
  const cache = new ScriptCache({ maxBytes: 8, maxEntryBytes: 6 });
  await consume(cache.capture('one', response('12345')));
  await consume(cache.capture('two', response('67890')));
  assert.equal(cache.get('one'), null); assert.ok(cache.get('two')); assert.ok(cache.bytes <= 8);
  await consume(cache.capture('big', response('123456789'))); assert.equal(cache.get('big'), null);
  const cancelled = cache.capture('cancelled', response()); await cancelled.body.cancel(); assert.equal(cache.get('cancelled'), null);
});
