import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const worker = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const bundle = readFileSync(new URL('../q9vx/sj.all.js', import.meta.url), 'utf8');
const scope = {};
vm.runInNewContext(worker.slice(worker.indexOf('function patchScramjetPromiseCatch('), worker.indexOf('async function quietScramjetRetryWarnings(')), scope);
function wrap(source, callback) {
  const start = source.indexOf('e.Proxy("Promise.prototype.catch"');
  const end = source.indexOf('}})}},6143:', start);
  assert.ok(start >= 0 && end > start);
  // Capture the actual wrapper registration; use a fake hook registry rather
  // than modifying Node's Promise.prototype during concurrent tests.
  const code = source.slice(start, end + 3);
  let hook;
  vm.runInNewContext(code, { e: { Proxy(name, value) { hook = value; } } });
  const call = { args: [callback] }; hook.apply(call);
  return call.args[0];
}
test('reproduces dropped rejection-recovery values in the vendored capture hook', async () => {
  assert.equal(await Promise.reject(new Error('test')).catch(wrap(bundle, () => 123)), undefined);
});
test('repaired hook preserves values, promises, receiver and thrown failures', async () => {
  const patched = scope.patchScramjetPromiseCatch(bundle);
  assert.equal(await Promise.reject(1).catch(wrap(patched, () => 123)), 123);
  assert.equal(await Promise.reject(1).catch(wrap(patched, async () => ({ ok: true }))).then(v => v.ok), true);
  const receiver = {};
  assert.equal(wrap(patched, function () { return this; }).call(receiver), receiver);
  const error = new Error('rethrow');
  await assert.rejects(Promise.reject(1).catch(wrap(patched, () => { throw error; })), e => e === error);
});
test('repair is idempotent and refuses changed or ambiguous engine bundles', () => {
  const patched = scope.patchScramjetPromiseCatch(bundle);
  assert.equal(scope.patchScramjetPromiseCatch(patched), patched);
  assert.equal(scope.patchScramjetPromiseCatch('future engine'), 'future engine');
  assert.equal(scope.patchScramjetPromiseCatch(bundle + bundle), bundle + bundle);
});
