import test from 'node:test';
import assert from 'node:assert/strict';
import HttpBridgeTransport from '../httpbridge/index.mjs';

test('heartbeat stream preserves text/binary and resumes polling after stream loss', async () => {
  const originalFetch = globalThis.fetch;
  const originalChannel = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = class { postMessage() {} };
  const calls = [], messages = [];
  let opens = 0;
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  globalThis.fetch = async (input) => {
    const url = String(input); calls.push(url);
    if (url.endsWith('/open')) return Response.json({ id: 'test', events: '/api/pollbridge/events/test' });
    if (url.includes('/events/')) {
      assert.match(url, /heartbeat=1/);
      return new Response(': ready\n\nevent: open\ndata: {"seq":1}\n\nevent: message\ndata: {"seq":2,"data":"aGk=","binary":false}\n\n', { headers: { 'content-type': 'application/octet-stream' } });
    }
    if (url.includes('/poll/')) {
      assert.match(url, /after=2/);
      return Response.json({ events: [
        { seq: 3, event: 'message', data: { data: 'AQI=', binary: true } },
        { seq: 4, event: 'close', data: { code: 1000 } },
      ], closed: true });
    }
    return new Response(null, { status: 204 });
  };
  try {
    const bridge = new HttpBridgeTransport({ base: 'https://backend.test/api/wsbridge', pollBase: 'https://backend.test/api/pollbridge', websocketMode: 'heartbeat' });
    bridge.connect(new URL('wss://echo.test/'), [], {}, () => { opens++; }, value => messages.push(value), finish, error => assert.fail(error));
    await done;
    assert.equal(opens, 1);
    assert.equal(messages[0], 'hi');
    assert.deepEqual([...new Uint8Array(messages[1])], [1, 2]);
    assert.equal(calls.filter(url => url.endsWith('/open')).length, 1);
  } finally { globalThis.fetch = originalFetch; globalThis.BroadcastChannel = originalChannel; }
});

test('heartbeat is off by default', () => {
  assert.equal(new HttpBridgeTransport({ base: 'https://backend.test' }).heartbeatStream, false);
});
