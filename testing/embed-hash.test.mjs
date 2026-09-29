import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const start = html.indexOf('  function decodeUrlToken(value) {');
const end = html.indexOf('  var isSnappingBack = false;', start);
assert.ok(start >= 0 && end > start);
const context = vm.createContext({
  location: { hash: '' }, URL, atob, Uint8Array, TextDecoder,
});
vm.runInContext(html.slice(start, end), context);

test('embed accepts plain, prefixed, and unprefixed Base64 URL hashes', () => {
  const target = 'https://example.com/é?q=one&two=2#section';
  const encoded = Buffer.from(target).toString('base64');
  const variants = [target, 'b64.' + encoded, encoded,
    encoded.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')];
  for (const value of variants) {
    context.location.hash = '#' + value;
    assert.equal(context.parseHashUrl(), new URL(target).href);
  }
  context.location.hash = '#example.com';
  assert.equal(context.parseHashUrl(), 'https://example.com/');
  context.location.hash = '#b64.invalid!';
  assert.equal(context.parseHashUrl(), '');
});
