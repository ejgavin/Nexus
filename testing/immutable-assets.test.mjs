import test from 'node:test';
import assert from 'node:assert/strict';
import { ImmutableAssets, immutableAssetKey } from '../hybrid/immutable-assets.mjs';

function asset(text = 'export const value = 1;', extra = {}) {
  return { status: 200, headers: { 'content-type': 'application/javascript', 'cache-control': 'public, max-age=31536000, immutable', ...extra },
    body: new Response(text).body };
}
test('overlapping and repeated immutable script requests share one encrypted upstream load', async () => {
  const cache = new ImmutableAssets();
  let calls = 0;
  const load = async () => { calls++; return asset(); };
  const first = await Promise.all(Array.from({ length: 20 }, () => cache.request('script', load)));
  for (const response of first) assert.equal(new TextDecoder().decode(response.body), 'export const value = 1;');
  first[0].body[0] = 0;
  const next = await cache.request('script', load);
  assert.equal(new TextDecoder().decode(next.body), 'export const value = 1;');
  assert.equal(calls, 1);
});
test('keys isolate signed URL queries, cookies and destination hosts', () => {
  const url = new URL('https://beta.cinecat.eu/_app/immutable/nodes/0.bXaQfgAy.js?v=1');
  const key = immutableAssetKey(url, 'GET', null, { Cookie: 'a=1' });
  assert.ok(key);
  assert.notEqual(key, immutableAssetKey(url, 'GET', null, { Cookie: 'a=2' }));
  assert.notEqual(key, immutableAssetKey(new URL(url.href.replace('v=1', 'v=2')), 'GET', null, { Cookie: 'a=1' }));
  for (const path of ['/api/results', '/player.m3u8', '/dynamic.js']) assert.equal(immutableAssetKey(new URL(path, url), 'GET', null, {}), null);
  assert.equal(immutableAssetKey(url, 'POST', null, {}), null);
  assert.equal(immutableAssetKey(url, 'GET', null, { Range: 'bytes=0-1' }), null);
  assert.equal(immutableAssetKey(url, 'GET', null, { 'Cache-Control': 'no-cache' }), null);
});
test('no-store, private, expired, cookie-setting and failed responses are not retained', async () => {
  for (const headers of [ { 'cache-control': 'no-store' }, { 'cache-control': 'private, max-age=500' },
    { age: '999999999' }, { 'set-cookie': 'session=secret' }, { vary: '*' } ]) {
    const cache = new ImmutableAssets();
    const value = await cache.request('script', async () => asset('hello', headers));
    assert.equal(cache.completed.size, 0);
    await new Response(value.body).arrayBuffer();
  }
  const cache = new ImmutableAssets();
  const failure = await cache.request('script', async () => ({ ...asset(), status: 500 }));
  await failure.body.cancel();
  assert.equal(cache.completed.size, 0);
});
test('expired entries revalidate and memory retention remains bounded', async () => {
  const cache = new ImmutableAssets(); let calls = 0;
  const load = async () => { calls++; return asset('x'.repeat(300 * 1024)); };
  await cache.request('one', load);
  cache.completed.get('one').until = 0;
  await cache.request('one', load);
  assert.equal(calls, 2);
  for (let i = 0; i < 24; i++) await cache.request('asset-' + i, load);
  assert.ok(cache.completed.size <= 16);
  assert.ok(cache.bytes <= 4 * 1024 * 1024);
});
test('oversized scripts stream intact instead of being pinned in the cache', async () => {
  const cache = new ImmutableAssets(), text = 'x'.repeat(600 * 1024);
  const response = await cache.request('large', async () => asset(text));
  assert.equal(cache.completed.size, 0);
  assert.equal(await new Response(response.body).text(), text);
});
test('a cancelled follower does not abort the other script consumer', async () => {
  const cache = new ImmutableAssets(), abort = new AbortController();
  let finish;
  const load = async () => { await new Promise(resolve => { finish = resolve; }); return asset(); };
  const owner = cache.request('script', load);
  const follower = cache.request('script', load, abort.signal);
  abort.abort();
  await assert.rejects(follower, { name: 'AbortError' });
  finish();
  assert.equal((await owner).status, 200);
});
