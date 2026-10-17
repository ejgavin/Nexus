import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import HttpBridgeTransport, { bridgeResponseStatus } from '../httpbridge/index.mjs';

const originalFetch = globalThis.fetch;
const originalChannel = globalThis.BroadcastChannel;
globalThis.BroadcastChannel = class { postMessage() {} };
after(() => { globalThis.fetch = originalFetch; globalThis.BroadcastChannel = originalChannel; });

test('bridge rejects missing, opaque and informational statuses before Response construction', () => {
  for (const value of [undefined, null, '', 0, 101, 199, 600, 200.5, 'bad']) {
    assert.throws(() => bridgeResponseStatus(value), /invalid upstream status/);
  }
  for (const value of [200, 204, 304, 429, 599, '429']) {
    assert.equal(bridgeResponseStatus(value), Number(value));
  }
});

test('bridge preserves challenge status, headers and body', async () => {
  globalThis.fetch = async input => {
    if (String(input).endsWith('/stream')) {
      return new Response(JSON.stringify({ error: 'unknown bridge endpoint' }), {
        status: 404, headers: { 'content-type': 'application/json' },
      });
    }
    return Response.json({
      status: 429, statusText: 'Too Many Requests',
      headers: { 'x-vercel-mitigated': 'challenge' }, body: btoa('checkpoint'),
    });
  };
  const result = await new HttpBridgeTransport('https://bridge.example').request(new URL('https://site.example/'), 'GET', null, {});
  assert.equal(result.status, 429);
  assert.equal(result.headers['x-vercel-mitigated'], 'challenge');
  assert.equal(new TextDecoder().decode(result.body), 'checkpoint');
});

test('HEAD and null-body statuses do not create body-bearing responses', async () => {
  for (const [method, status] of [['HEAD', 200], ['GET', 204], ['GET', 205], ['GET', 304]]) {
    globalThis.fetch = async input => {
      if (String(input).endsWith('/stream')) {
        return new Response(JSON.stringify({ error: 'unknown bridge endpoint' }), {
          status: 404, headers: { 'content-type': 'application/json' },
        });
      }
      return Response.json({ status, headers: {}, body: btoa('ignored') });
    };
    const result = await new HttpBridgeTransport('https://bridge.example').request(new URL('https://site.example/'), method, null, {});
    assert.equal(result.body, null);
    assert.equal(result.status, status);
  }
});
