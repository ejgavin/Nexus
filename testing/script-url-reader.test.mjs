import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const worker = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const bundle = readFileSync(new URL('../q9vx/sj.all.js', import.meta.url), 'utf8');
const patchContext = {};
vm.runInNewContext(worker.slice(worker.indexOf('function patchScramjetUrlReader('), worker.indexOf('async function quietScramjetRetryWarnings(')), patchContext);
const patched = patchContext.patchScramjetUrlReader(bundle);
const codecContext = {};
const config = readFileSync(new URL('../config.js', import.meta.url), 'utf8');
vm.runInNewContext(config.slice(config.indexOf('function nexusLegacyCodecEncode('), config.indexOf('self.__nexusLegacyCodecEncode')), codecContext);

function reader(source, prefix = '/math/_nexus-v120/') {
  // Exercise the actual vendored reader, with precisely its module bindings.
  const module = source.slice(source.indexOf('1472:function'), source.indexOf('1561:function'));
  const body = module.slice(module.indexOf('function c(e)'), module.lastIndexOf('}'));
  const context = {
    URL, location: { origin: 'https://nexus.test' },
    a(value) { try { return new URL(value); } catch { return null; } },
    n: { $W: { prefix }, P_: codecContext.nexusCodecDecode },
  };
  vm.runInNewContext(body, context);
  return context.c;
}

const script = 'https://www.youtube.com/s/_/ytmainappweb/_/js/k=test/m=kevlar_main_module';
test('reproduces the vendored script URL corruption before the patch', () => {
  assert.notEqual(reader(bundle)(script), script);
});
test('already-unwrapped absolute script URLs and app assets are unchanged', () => {
  const decode = reader(patched);
  for (const url of [script, 'https://nexus.test/config.js?build=nexus-v120', 'https://other.test/math/https%3A%2F%2Fexample.com%2F', '/relative.js', 'data:text/javascript,1', 'blob:https://www.youtube.com/id']) {
    assert.equal(decode(url), url);
  }
});
test('current, previous and legacy Nexus script routes return the exact destination', () => {
  const decode = reader(patched);
  for (const prefix of ['/math/', '/math/_nexus-v101/', '/math/_nexus-v120/']) {
    for (const encode of [encodeURIComponent, codecContext.nexusNx1CodecEncode]) {
      assert.equal(decode('https://nexus.test' + prefix + encode(script)), script);
    }
  }
});
test('proxy fragments survive URL reads without stripping a direct URL fragment', () => {
  const decode = reader(patched);
  assert.equal(decode(script + '#section'), script + '#section');
  assert.equal(decode('https://nexus.test/math/_nexus-v120/' + encodeURIComponent(script) + '#section'), script + '#section');
});
test('patch is idempotent, refuses ambiguous/new bundles and leaves URL writes unchanged', () => {
  assert.equal(patchContext.patchScramjetUrlReader(patched), patched);
  assert.equal(patchContext.patchScramjetUrlReader('unrecognized future bundle'), 'unrecognized future bundle');
  assert.equal(patchContext.patchScramjetUrlReader(bundle + bundle), bundle + bundle);
  const writeStart = bundle.indexOf('function l(e,t){', bundle.indexOf('1472:function'));
  const writer = bundle.slice(writeStart, bundle.indexOf('function c(e)', writeStart));
  assert.ok(patched.includes(writer));
  assert.match(worker, /var quiet = patchScramjetMuxPortRecovery\(patchScramjetMuxPortResponder\(patchScramjetPromiseCatch\(patchScramjetUrlReader\(source\)\)\)\)/);
});
