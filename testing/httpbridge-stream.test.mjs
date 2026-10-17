import test from 'node:test';
import assert from 'node:assert/strict';
import HttpBridgeTransport, { readBridgeStreamResponse } from '../httpbridge/index.mjs';

const encoder = new TextEncoder();

function frame(metadata, ...bodyChunks) {
  const json = encoder.encode(JSON.stringify({ v: 1, ...metadata }));
  const prefix = new Uint8Array(8 + json.byteLength);
  prefix.set([0x4e, 0x58, 0x53, 0x54]);
  new DataView(prefix.buffer).setUint32(4, json.byteLength);
  prefix.set(json, 8);
  return [prefix, ...bodyChunks.map(chunk => encoder.encode(chunk))];
}

test('stream bridge exposes upstream status/headers and returns first bytes before EOF', async () => {
  let releaseTail;
  let upstreamFinished = false;
  const tailReady = new Promise(resolve => { releaseTail = resolve; });
  const chunks = frame({
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'content-type': 'video/mp2t',
      'content-range': 'bytes 0-5/6',
      'content-length': '6',
    },
  }, 'abc');
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(chunks[0]);
      controller.enqueue(chunks[1]);
      tailReady.then(() => {
        upstreamFinished = true;
        controller.enqueue(encoder.encode('def'));
        controller.close();
      });
    },
  }, { highWaterMark: 0 }), {
    status: 200,
    headers: { 'content-type': 'application/octet-stream' },
  });

  const proxied = await readBridgeStreamResponse(response, 'GET', true);
  assert.equal(proxied.status, 206);
  assert.equal(proxied.headers['content-range'], 'bytes 0-5/6');
  assert.equal(proxied.headers['cache-control'], 'no-store');
  assert.equal(upstreamFinished, false);

  const reader = proxied.body.getReader();
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), 'abc');
  assert.equal(upstreamFinished, false, 'first proxied bytes should arrive while upstream is still open');

  releaseTail();
  const second = await reader.read();
  assert.equal(new TextDecoder().decode(second.value), 'def');
  assert.equal((await reader.read()).done, true);
  assert.equal(upstreamFinished, true);
});

test('stream bridge rejects malformed metadata and cancels its source', async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode('not-a-frame')); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }), { status: 200 });
  await assert.rejects(readBridgeStreamResponse(response), /frame signature/);
  assert.equal(cancelled, true);
});

test('stream bridge handles bodyless upstream statuses without constructing an invalid body', async () => {
  const chunks = frame({ status: 204, statusText: 'No Content', headers: {} });
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(chunks[0]); controller.close(); },
  }, { highWaterMark: 0 }), { status: 200 });
  const proxied = await readBridgeStreamResponse(response, 'GET');
  assert.equal(proxied.status, 204);
  assert.equal(proxied.body, null);
});

test('HTTP bridge transport returns as soon as the stream metadata arrives, not at upstream EOF', async t => {
  const originalFetch = globalThis.fetch;
  const originalBroadcastChannel = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = class { postMessage() {} close() {} };
  let releaseTail;
  let upstreamFinished = false;
  const tailReady = new Promise(resolve => { releaseTail = resolve; });
  const wireChunks = frame({
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'video/mp4' },
  }, 'first');
  globalThis.fetch = async input => {
    assert.match(String(input), /\/api\/wsbridge\/stream$/);
    return new Response(new ReadableStream({
      start(controller) {
        for (const chunk of wireChunks) controller.enqueue(chunk);
        tailReady.then(() => {
          upstreamFinished = true;
          controller.enqueue(encoder.encode('tail'));
          controller.close();
        });
      },
    }, { highWaterMark: 0 }), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
    });
  };
  t.after(() => {
    releaseTail?.();
    globalThis.fetch = originalFetch;
    globalThis.BroadcastChannel = originalBroadcastChannel;
  });

  const transport = new HttpBridgeTransport({ base: 'https://bridge.test/api/wsbridge' });
  const result = await transport.request(new URL('https://media.test/video.mp4'), 'GET', null, {}, null);
  assert.equal(result.status, 200);
  const reader = result.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'first');
  assert.equal(upstreamFinished, false);
  releaseTail();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'tail');
  assert.equal((await reader.read()).done, true);
});

test('old backend compatibility uses JSON only when it explicitly lacks the stream route', async t => {
  const originalFetch = globalThis.fetch;
  const originalBroadcastChannel = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = class { postMessage() {} close() {} };
  const paths = [];
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path.endsWith('/stream')) {
      return new Response(JSON.stringify({ error: 'unknown bridge endpoint' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'text/plain' },
      body: Buffer.from('legacy').toString('base64'),
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.BroadcastChannel = originalBroadcastChannel;
  });

  const transport = new HttpBridgeTransport({ base: 'https://bridge.test/api/wsbridge' });
  const result = await transport.request(new URL('https://site.test/page'), 'GET', null, {}, null);
  assert.deepEqual(paths, ['/api/wsbridge/stream', '/api/wsbridge/request']);
  assert.equal(result.status, 200);
  assert.equal(new TextDecoder().decode(result.body), 'legacy');
});
