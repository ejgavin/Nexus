import assert from 'node:assert/strict';
import test from 'node:test';

test('Bare refreshes media manifests without changing normal request headers or cache keys', async () => {
  const nativeFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    return new Response('', {
      headers: {
        'x-bare-status': '200',
        'x-bare-headers': '{}',
      },
    });
  };
  try {
    const { default: BareTransport } = await import('../baremod/index.mjs?test=manifest-cache');
    const bare = new BareTransport('https://bare.example/api/bare/');
    const playlist = new URL('https://video.example/master.m3u8?token=abc');
    const headers = { Referer: 'https://aether.ist/media/show', Origin: 'https://aether.ist' };
    await bare.request(playlist, 'GET', null, headers, null);
    await bare.request(playlist, 'GET', null, headers, null);
    assert.equal(requests[0].options.cache, 'no-store');
    assert.equal(requests[1].options.cache, 'no-store');
    assert.notEqual(requests[0].url, requests[1].url);
    assert.equal(JSON.parse(requests[0].options.headers.get('x-bare-headers')).Referer, headers.Referer);
    assert.equal(JSON.parse(requests[0].options.headers.get('x-bare-headers')).Origin, headers.Origin);

    const sourceLookup = new URL('https://nebula.aether.cx/tv/97546/1/1?ser=tik');
    await bare.request(sourceLookup, 'GET', null, headers, null);
    await bare.request(sourceLookup, 'GET', null, headers, null);
    assert.equal(requests[2].options.cache, 'no-store');
    assert.notEqual(requests[2].url, requests[3].url);
    assert.equal(requests[2].options.headers.get('x-bare-url'), sourceLookup.href);

    await bare.request(new URL('https://video.example/seg-1.ts'), 'GET', null, headers, null);
    await bare.request(new URL('https://video.example/seg-1.ts'), 'GET', null, headers, null);
    assert.equal(requests[4].options.cache, undefined);
    assert.equal(requests[4].url, requests[5].url);
  } finally {
    globalThis.fetch = nativeFetch;
  }
});
