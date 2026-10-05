import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const worker = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const bundle = readFileSync(new URL('../q9vx/sj.all.js', import.meta.url), 'utf8');
const patchSource = worker.slice(
  worker.indexOf('function patchScramjetYouTubeRequestContext('),
  worker.indexOf('async function quietScramjetRetryWarnings('),
);
const context = {};
vm.runInNewContext(patchSource, context);

const skippedContext = 'e.toString().includes("youtube.com")||(m.set("Referer",e.href),m.set("Origin",e.origin))';
const restoredContext = '(m.set("Referer",e.href),m.set("Origin",e.origin))';

test('YouTube requests receive the upstream Referer and Origin like other proxied pages', () => {
  assert.equal(bundle.split(skippedContext).length - 1, 1);
  const patched = context.patchScramjetYouTubeRequestContext(bundle);
  assert.equal(patched.includes(skippedContext), false);
  assert.equal(patched.split(restoredContext).length - 1, 1);
  assert.equal(context.patchScramjetYouTubeRequestContext(patched), patched);
});

test('YouTube request-context patch fails closed for unknown or ambiguous bundles', () => {
  assert.equal(context.patchScramjetYouTubeRequestContext('future bundle'), 'future bundle');
  assert.equal(context.patchScramjetYouTubeRequestContext(bundle + bundle), bundle + bundle);
});
