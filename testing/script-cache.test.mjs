import test from 'node:test';
import assert from 'node:assert/strict';
import { ScriptCache, scriptCacheKey } from '../hybrid/script-cache.mjs';
const url = new URL('https://beta.cinecat.eu/_app/immutable/chunks/abcdefgh.js');
const response = (body = 'export default 42', policy = 'public, max-age=3600, immutable') => ({ status: 200,
  headers: { 'content-type': 'application/javascript', 'cache-control': policy }, body: new Response(body).body });
const consume = async r => new Response(r.body).text();
test('public hashed code is cached only after complete consumption, with independent returned bytes', async () => {
  const cache = new ScriptCache(); const key = scriptCacheKey(url, 'GET', null, {});
  const r = cache.capture(key, response()); assert.equal(cache.get(key), null);
  assert.equal(await consume(r), 'export default 42');
  const a = cache.get(key), b = cache.get(key); a.body[0] = 0;
  assert.equal(await consume(b), 'export default 42');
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
