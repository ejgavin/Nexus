import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const worker = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const bundle = readFileSync(new URL('../q9vx/sj.all.js', import.meta.url), 'utf8');
const start = worker.indexOf('function patchScramjetModulePreloads(');
const end = worker.indexOf('\nasync function quietScramjetRetryWarnings(', start);
const context = vm.createContext({});
assert.ok(start >= 0 && end > start, 'module-preload patch function should exist');
vm.runInContext(worker.slice(start, end), context);

test('modulepreload URLs receive the same module marker as module script URLs', () => {
  const patched = context.patchScramjetModulePreloads(bundle);
  assert.notEqual(patched, bundle);
  assert.ok(patched.indexOf('modulepreload(?:\\s|$)') < patched.indexOf('"script"===t.name&&"module"===t.attribs.type'));
  assert.match(patched, /t\.attribs\.href\+=\(t\.attribs\.href\.indexOf\("\?"\)<0\?"\?":"&"\)\+"type=module"/);
  assert.ok(patched.includes('t.attribs.src=t.attribs.src+"?type=module"'));

  const linkStart = patched.indexOf('"link"===t.name&&/(?:^|\\s)modulepreload');
  const linkEnd = patched.indexOf(',"script"===t.name&&"module"===t.attribs.type', linkStart);
  assert.ok(linkStart >= 0 && linkEnd > linkStart, 'link rule should precede the module-script rule');
  const linkRule = patched.slice(linkStart, linkEnd);
  const applyLinkRule = vm.runInNewContext(`(function(t){return (${linkRule})})`);
  const withQuery = { name: 'link', attribs: { rel: 'preload modulepreload', href: 'https://nexus.test/math/app.js?asset=3' } };
  applyLinkRule(withQuery);
  assert.equal(withQuery.attribs.href, 'https://nexus.test/math/app.js?asset=3&type=module');
  const alreadyMarked = { name: 'link', attribs: { rel: 'modulepreload', href: 'https://nexus.test/math/app.js?type=module' } };
  applyLinkRule(alreadyMarked);
  assert.equal(alreadyMarked.attribs.href, 'https://nexus.test/math/app.js?type=module');
});

test('module-preload patch is idempotent and refuses unknown or ambiguous bundles', () => {
  const patched = context.patchScramjetModulePreloads(bundle);
  assert.equal(context.patchScramjetModulePreloads(patched), patched);
  assert.equal(context.patchScramjetModulePreloads('future Scramjet bundle'), 'future Scramjet bundle');
  assert.equal(context.patchScramjetModulePreloads(bundle + bundle), bundle + bundle);
});

