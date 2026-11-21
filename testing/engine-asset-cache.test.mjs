import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const cache = source.slice(source.indexOf('var nexusEngineAssets = new Map();'), source.indexOf('\nfunction delay(ms)'));
const wasmStart = source.indexOf('function loadScramjetWasmScript(request)');
const wasm = source.slice(wasmStart, source.indexOf("\nself.addEventListener('fetch'", wasmStart));
function setup(fetch) {
  const context = vm.createContext({ fetch, Response, Headers, URL, Uint8Array, btoa, L: { log() {}, warn() {} } });
  vm.runInContext(cache + wasm, context);
  return context;
}
const bundle = readFileSync(new URL('../q9vx/sj.all.js', import.meta.url), 'utf8');
const wasmBytes = readFileSync(new URL('../q9vx/sj.wasm.wasm', import.meta.url));
const bundleUrl = 'https://nexus.test/q9vx/sj.all.js?build=test&scramjetlogs=0';

test('concurrent and repeated versioned bundle loads fetch/transform once; bodies are independent', async () => {
  let calls = 0;
  const scope = setup(async () => { calls++; return new Response(bundle); });
  const responses = await Promise.all(Array.from({ length: 20 }, () => scope.loadScramjetBundle({}, new URL(bundleUrl))));
  const bodies = await Promise.all(responses.map(response => response.text()));
  assert.equal(calls, 1);
  assert.ok(bodies.every(body => body === bodies[0]));
  assert.match(bodies[0], /nxPopupHardBlock/);
  assert.ok(bodies[0].includes('modulepreload(?:\\s|$)'));
  assert.match(bodies[0], /t\.attribs\.href\+=\(t\.attribs\.href\.indexOf\("\?"\)<0\?"\?":"&"\)\+"type=module"/);
  assert.match(bodies[0], /nexusMuxWorkers/);
  assert.equal(await (await scope.loadScramjetBundle({}, new URL(bundleUrl))).text(), bodies[0]);
  assert.equal(calls, 1);
});

test('log modes and new builds are isolated; development URLs never get pinned', async () => {
  let calls = 0;
  const scope = setup(async () => { calls++; return new Response(bundle); });
  const off = await (await scope.loadScramjetBundle({}, new URL(bundleUrl))).text();
  const on = await (await scope.loadScramjetBundle({}, new URL(bundleUrl.replace('logs=0', 'logs=1')))).text();
  assert.notEqual(on, off);
  await scope.loadScramjetBundle({}, new URL(bundleUrl.replace('build=test', 'build=next')));
  await scope.loadScramjetBundle({}, new URL('https://nexus.test/q9vx/sj.all.js'));
  await scope.loadScramjetBundle({}, new URL('https://nexus.test/q9vx/sj.all.js'));
  assert.equal(calls, 5);
  assert.ok(scope.nexusEngineAssets.size <= 4);
});

test('failed bundle loads are retryable rather than permanently cached', async () => {
  let calls = 0;
  const scope = setup(async () => { if (++calls === 1) throw new Error('offline'); return new Response(bundle); });
  await assert.rejects(scope.loadScramjetBundle({}, new URL(bundleUrl)), /offline/);
  assert.equal((await scope.loadScramjetBundle({}, new URL(bundleUrl))).status, 200);
  assert.equal(calls, 2);
});

test('explicit reload bypasses retained assets even with the same build', async () => {
  let calls = 0;
  const scope = setup(async () => { calls++; return new Response(bundle); });
  await scope.loadScramjetBundle({}, new URL(bundleUrl));
  await scope.loadScramjetBundle({ cache: 'reload' }, new URL(bundleUrl));
  await scope.loadScramjetBundle({}, new URL(bundleUrl));
  assert.equal(calls, 2);
});

test('versioned WASM imports share one bootstrap; failed responses are evicted', async () => {
  let calls = 0;
  const scope = setup(async () => { calls++; return calls === 1 ? new Response('unavailable', { status: 503 }) : new Response(wasmBytes); });
  const request = { url: 'https://nexus.test/q9vx/sj.wasm.wasm?build=test' };
  assert.equal((await scope.loadScramjetWasmScript(request)).status, 503);
  const responses = await Promise.all(Array.from({ length: 20 }, () => scope.loadScramjetWasmScript(request)));
  assert.equal(calls, 2);
  const scripts = await Promise.all(responses.map(response => response.text()));
  assert.ok(scripts.every(script => script === scripts[0]));
  const target = { self: {} };
  vm.runInNewContext(scripts[0], target);
  assert.deepEqual(Buffer.from(target.self.WASM, 'base64'), wasmBytes);
});
