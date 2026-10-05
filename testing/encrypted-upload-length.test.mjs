import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { createEncryptedFetch } from '../transport-security/index.mjs';

test('encrypted Bare forwards plaintext upload length rather than ciphertext length', { skip: !process.env.NEXUS_BACKEND_PATH }, async () => {
  const require = createRequire(import.meta.url), root = process.env.NEXUS_BACKEND_PATH;
  const bare = require(root + '/bare.js');
  const { createSecureTransport } = require(root + '/secure-transport.js');
  const origin = 'https://sparkly-bunny-a6142a.netlify.app';
  const secure = createSecureTransport({ origins: [origin] });
  let received;
  const upstream = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => { received = { headers: req.headers, bytes: Buffer.concat(chunks) }; res.end('ok'); });
  });
  const gateway = createServer((req, res) => secure.handle(req, res, bare).catch(() => res.destroy()));
  const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await listen(upstream); await listen(gateway);
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const instance = bare.getBare(), filter = instance.options.filterRemote;
  instance.options.filterRemote = url => url.origin === target ? undefined : filter(url);
  try {
    const f = createEncryptedFetch((url, init) => fetch(url, { ...init, headers: { ...init?.headers, Origin: origin } }), { enabled: true, clientOrigin: origin });
    const response = await f(`http://127.0.0.1:${gateway.address().port}/api/bare/v3/`, {
      method: 'POST', body: new Uint8Array([1, 2, 3]), signal: AbortSignal.timeout(5000),
      headers: { 'x-bare-url': target + '/upload', 'x-bare-forward-headers': 'content-length', 'x-bare-headers': JSON.stringify({ Host: new URL(target).host }) },
    });
    assert.equal(response.headers.get('x-bare-status'), '200');
    assert.equal(await response.text(), 'ok');
    assert.equal(received.headers['content-length'], '3');
    assert.equal(received.headers['transfer-encoding'], undefined);
    assert.deepEqual([...received.bytes], [1, 2, 3]);
  } finally {
    instance.options.filterRemote = filter;
    upstream.closeAllConnections(); gateway.closeAllConnections();
    await Promise.all([upstream, gateway].map(s => new Promise(resolve => s.close(resolve))));
  }
});
