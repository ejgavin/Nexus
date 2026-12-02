import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const start = source.indexOf('async function preserveRequestBody(');
const end = source.indexOf('\n// Scramjet reconstructs the browser-facing Response', start);
assert.ok(start >= 0 && end > start, 'service-worker request body helper is present');

function contextFor(targetUrl) {
  const diagnostics = [];
  const context = {
    Request,
    Response,
    ReadableStream,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    FetchEvent: class FetchEvent {
      constructor(type, init) { this.type = type; this.request = init.request; }
    },
    decodedApplicationTarget: () => targetUrl ? new URL(targetUrl) : null,
    requestBodyStreamsTransfer: () => true,
    postWorkspaceEvent: (...args) => diagnostics.push(args),
    L: { err() {} },
  };
  vm.runInNewContext(source.slice(start, end), context);
  return { context, diagnostics };
}

test('Motif Next.js action body is buffered even when streams are transferable', async () => {
  const { context, diagnostics } = contextFor('https://chat.motiftech.io/chat');
  const bodyText = '["hello from action"]';
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(bodyText));
      controller.close();
    },
  });
  const request = new Request('https://proxy.test/math/action', {
    method: 'POST',
    headers: { 'Next-Action': 'opaque-action-id', 'Content-Type': 'text/plain;charset=UTF-8' },
    body: stream,
    duplex: 'half',
  });
  const result = await context.preserveRequestBody({ request, clientId: 'client' });

  assert.notEqual(result.request, request);
  assert.equal(await new Response(result.request.body).text(), bodyText);
  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics[1][0].details.bodyBytes, new TextEncoder().encode(bodyText).byteLength);
});

test('other transferable POST bodies keep the existing streaming path', async () => {
  const { context, diagnostics } = contextFor('https://example.com/chat');
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); controller.close(); },
  });
  const request = new Request('https://proxy.test/math/action', {
    method: 'POST', body: stream, duplex: 'half',
  });
  const event = { request };
  assert.equal(await context.preserveRequestBody(event), event);
  assert.equal(diagnostics.length, 0);
});
