import test from 'node:test';
import assert from 'node:assert/strict';

test('finite POST uploads forward real Content-Length; GET and streams do not', async () => {
  const native = globalThis.fetch, requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push(options);
    return new Response('', { headers: { 'x-bare-status': '200', 'x-bare-headers': '{}' } });
  };
  try {
    const { default: Bare } = await import('../baremod/index.mjs?upload-length-test');
    const bare = new Bare('https://backend.test/api/bare/');
    const remote = new URL('https://video.test/videoplayback');
    await bare.request(remote, 'POST', new Uint8Array([1, 2, 3]), {}, null);
    assert.equal(requests[0].headers.get('x-bare-forward-headers'), 'content-length');
    assert.equal(requests[0].body.byteLength, 3);
    assert.equal(JSON.parse(requests[0].headers.get('x-bare-headers'))['Content-Length'], undefined);
    await bare.request(remote, 'GET', null, {}, null);
    assert.equal(requests[1].headers.get('x-bare-forward-headers'), null);
    await bare.request(remote, 'POST', new ReadableStream({ start(c) { c.close(); } }), {}, null);
    assert.equal(requests[2].headers.get('x-bare-forward-headers'), null);
  } finally { globalThis.fetch = native; }
});
