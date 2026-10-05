import assert from 'node:assert/strict';
import test from 'node:test';
import { MetadataRequests, metadataKey } from '../hybrid/metadata-requests.mjs';

const result = (text = '{"items":[1]}', type = 'application/json') => ({
  status: 200, headers: { 'content-type': type }, body: new Response(text).body,
});
test('overlapping searches share one request, with independent bytes and no completed cache', async () => {
  const requests = new MetadataRequests(); let calls = 0, release;
  const wait = new Promise(resolve => { release = resolve; });
  const load = async () => { calls++; await wait; return result(); };
  const one = requests.request('query', load), two = requests.request('query', load);
  release(); const [a, b] = await Promise.all([one, two]);
  assert.equal(calls, 1); assert.deepEqual(a.body, b.body); assert.notEqual(a.body, b.body);
  a.body[0] = 0; assert.equal(b.body[0], 123);
  await requests.request('query', load); assert.equal(calls, 2);
  assert.equal(requests.pending.size, 0);
});
test('cancelling one caller leaves the other lookup running', async () => {
  const requests = new MetadataRequests(), controller = new AbortController();
  let release, sharedSignal;
  const wait = new Promise(resolve => { release = resolve; });
  const load = async signal => { sharedSignal = signal; await wait; return result(); };
  const one = requests.request('query', load, controller.signal);
  const two = requests.request('query', load);
  controller.abort(); await assert.rejects(one, { name: 'AbortError' });
  assert.equal(sharedSignal.aborted, false);
  release(); await two;
});
test('non-JSON bodies stay streaming and are not shared or aborted', async () => {
  const requests = new MetadataRequests(); let calls = 0;
  const load = async signal => { calls++; const r = result('bytes', 'application/octet-stream'); r.signal = signal; return r; };
  const [a, b] = await Promise.all([requests.request('query', load), requests.request('query', load)]);
  assert.equal(calls, 2); assert.equal(a.signal.aborted, false);
  assert.equal(await new Response(a.body).text(), 'bytes');
  assert.equal(await new Response(b.body).text(), 'bytes');
});
test('large JSON is passed through byte-for-byte without an unbounded shared buffer', async () => {
  const requests = new MetadataRequests(), text = 'x'.repeat(600000);
  const a = await requests.request('query', async () => result(text));
  assert.equal(await new Response(a.body).text(), text);
});
test('keys preserve full queries, credentials and exclude media/ranges/SSE', () => {
  const key = (url, headers = {}, method = 'GET') => metadataKey(new URL(url), method, null, headers);
  const url = 'https://tracks.monochrome.st/search/tracks?q=one';
  assert.notEqual(key(url), key(url.replace('one', 'two')));
  assert.notEqual(key(url), key(url, { Cookie: 'session=2' }));
  assert.equal(key(url, { Range: 'bytes=0-' }), null);
  assert.equal(key(url, { Accept: 'text/event-stream' }), null);
  assert.equal(key(url, {}, 'POST'), null);
  assert.equal(key('https://tracks.monochrome.st/track/123'), null);
});
