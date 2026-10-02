import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const start = source.indexOf('function repairReconstructedResponse(response)');
const end = source.indexOf('\nasync function handleRequest', start);
const context = vm.createContext({ Response, Headers, L: { warn() {} } });
vm.runInContext(source.slice(start, end), context);

test('redirected binary responses are rebuilt without another network request', async () => {
  const response = new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'application/octet-stream' } });
  Object.defineProperty(response, 'redirected', { value: true });
  const repaired = context.repairReconstructedResponse(response);
  assert.notEqual(repaired, response);
  assert.equal(repaired.redirected, false);
  assert.deepEqual([...new Uint8Array(await repaired.arrayBuffer())], [1, 2, 3]);
});

test('ordinary binary streams stay untouched and HTTP failures keep their status', () => {
  const response = new Response('bytes', { status: 403, headers: { 'content-type': 'application/octet-stream' } });
  assert.equal(context.repairReconstructedResponse(response), response);
});
