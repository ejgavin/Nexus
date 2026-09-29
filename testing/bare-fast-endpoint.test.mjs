import assert from 'node:assert/strict';
import test from 'node:test';

test('updated servers enable stable no-store media/POST requests while normal assets keep caching', async () => {
  const nativeFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    return new Response('bytes', { headers: {
      'x-bare-status': '200', 'x-bare-headers': '{}', 'x-nexus-bare-no-store': '1',
    } });
  };
  try {
    const { default: Bare } = await import('../baremod/index.mjs?test=fast-endpoint');
    const bare = new Bare('https://bare.example/api/bare/');
    await bare.request(new URL('https://site.test/'), 'GET', null, {}, null);
    assert.match(requests[0].url, /cache=/);
    for (let index = 0; index < 30; index++) {
      await bare.request(new URL(`https://video.test/${index}.mp4`), 'GET', null,
        { Range: `bytes=${index * 1024}-${(index + 1) * 1024 - 1}`, Referer: 'https://site.test/player' }, null);
    }
    const media = requests.slice(1);
    assert.equal(new Set(media.map(request => request.url)).size, 1);
    assert.equal(media[0].url, 'https://bare.example/api/bare/v3/?nexus=stream');
    assert.ok(media.every(request => request.options.cache === 'default'));
    assert.equal(JSON.parse(media[12].options.headers.get('x-bare-headers')).Range, 'bytes=12288-13311');
    assert.equal(JSON.parse(media[12].options.headers.get('x-bare-headers')).Referer, 'https://site.test/player');
    assert.equal(media[12].options.headers.get('x-bare-url'), 'https://video.test/12.mp4');
    await bare.request(new URL('https://site.test/login'), 'POST', 'form', {}, null);
    assert.equal(requests.at(-1).url, media[0].url);
    assert.equal(requests.at(-1).options.body, 'form');
    await bare.request(new URL('https://site.test/style.css'), 'GET', null, {}, null);
    assert.match(requests.at(-1).url, /cache=/);
    assert.equal(requests.at(-1).options.cache, undefined);

    const cookie = 'session=' + 'x'.repeat(8500);
    const fragments = bare.createBareHeaders(new URL('https://site.test/'), { Cookie: cookie });
    assert.equal(fragments.has('x-bare-headers'), false);
    const joined = [...fragments].filter(([name]) => name.startsWith('x-bare-headers-'))
      .sort(([a], [b]) => Number(a.split('-').at(-1)) - Number(b.split('-').at(-1)))
      .map(([, value]) => value.slice(1)).join('');
    assert.equal(JSON.parse(joined).Cookie, cookie);
  } finally { globalThis.fetch = nativeFetch; }
});
