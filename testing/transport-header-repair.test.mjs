import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const source = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const fragment = source.slice(source.indexOf('function repairTransportHeaders('), source.indexOf('var _engineReady ='));
const context = { Headers, TextEncoder, URL };
vm.runInNewContext(fragment, context);
test('Unicode transport headers construct a Request while preserving URL/cookie meaning', () => {
  const headers = context.repairTransportHeaders({ Referer: 'https://example.com/曲', Cookie: 'name=音楽; session=abc', 'X-Name': '曲', Range: 'bytes=1-2' });
  assert.equal(Array.isArray(headers), false, 'BareMux requires a header dictionary, not an array of pairs');
  assert.equal(headers.Range, 'bytes=1-2');
  const request = new Request('https://example.com/', { headers });
  assert.equal(request.headers.get('referer'), 'https://example.com/%E6%9B%B2');
  assert.equal(request.headers.get('cookie'), 'name=%E9%9F%B3%E6%A5%BD; session=abc');
  assert.equal(request.headers.get('range'), 'bytes=1-2');
  assert.deepEqual([...request.headers.get('x-name')].map(c => c.charCodeAt(0)), [230, 155, 178]);
});
test('valid headers remain unchanged and forbidden newline values still fail', () => {
  const headers = new Headers({ Accept: 'video/*' });
  assert.equal(context.repairTransportHeaders(headers), headers);
  assert.throws(() => new Headers(context.repairTransportHeaders({ 'X-Test': 'a\r\nb' })));
});
