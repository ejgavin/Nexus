import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const start = html.indexOf('  function decodeRestrictionValue(value) {');
const end = html.indexOf('  var restrictPatterns = parseRestrictionList(restrictRaw);', start);
assert.ok(start >= 0 && end > start);
const context = vm.createContext({ atob, Uint8Array, TextDecoder });
vm.runInContext(html.slice(start, end), context);

test('restrict accepts plain, prefixed, standard and URL-safe Base64 values', () => {
  const values = [
    'aether.ist',
    'https://aether.ist/media/tmdb-tv-97546-ted-lasso/140381/2043514',
    'aether.ist,*.example.com',
  ];
  for (const value of values) {
    const encoded = Buffer.from(value).toString('base64');
    const urlSafe = encoded.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    for (const candidate of [value, encoded, urlSafe, 'b64.' + encoded]) {
      assert.deepEqual(Array.from(context.parseRestrictionList(candidate)), value.split(','));
    }
  }
  assert.deepEqual(Array.from(context.parseRestrictionList('b64.invalid!')), ['b64.invalid!']);
});
