import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const start = source.indexOf('async function loadScramjetWasmScript(request) {');
const end = source.indexOf("\nself.addEventListener('fetch'", start);
assert.ok(start >= 0 && end > start);
const helper = source.slice(start, end);

function loader(response) {
  const context = vm.createContext({ fetch: async () => response, Response, Uint8Array, btoa });
  vm.runInContext(helper, context);
  return context.loadScramjetWasmScript;
}

test('worker preload delivers executable JavaScript containing the exact rewriter bytes', async () => {
  const bytes = readFileSync(new URL('../q9vx/sj.wasm.wasm', import.meta.url));
  const result = await loader(new Response(bytes))({});
  assert.match(result.headers.get('content-type'), /application\/javascript/);
  const scope = { self: {} };
  vm.runInNewContext(await result.text(), scope);
  assert.deepEqual(Buffer.from(scope.self.WASM, 'base64'), bytes);
  assert.doesNotThrow(() => new WebAssembly.Module(Buffer.from(scope.self.WASM, 'base64')));
});

test('worker preload rejects an HTML error page instead of treating it as WASM', async () => {
  const result = await loader(new Response('<html>Error</html>'))({});
  assert.equal(result.status, 502);
  const script = await result.text();
  assert.throws(() => vm.runInNewContext(script), /not a WASM binary/);
});

test('worker preload preserves a failed asset status', async () => {
  const result = await loader(new Response('not found', { status: 404 }))({});
  assert.equal(result.status, 404);
  assert.match(result.headers.get('content-type'), /javascript/);
});
