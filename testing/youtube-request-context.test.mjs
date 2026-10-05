import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const worker = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const prefix = '/math/_nexus-v104/';
const context = {
  URL, Headers, _engine: { config: {} }, playgroundData: null,
  decodedApplicationTarget(value) {
    try {
      const url = new URL(value);
      if (url.origin !== 'https://nexus.test' || !url.pathname.startsWith(prefix)) return null;
      return new URL(decodeURIComponent(url.pathname.slice(prefix.length)));
    } catch { return null; }
  },
};
vm.runInNewContext(worker.slice(worker.indexOf('function restoreYouTubeRequestContext('),
  worker.indexOf('// Hyperbeam can execute')), context);
const client = (page) => ({ url: 'https://nexus.test' + prefix + encodeURIComponent(page) });

test('actual engine event repairs media context without changing signed URLs or body bytes', () => {
  const body = new Uint8Array([0, 255, 1]);
  const event = { client: client('https://www.youtube.com/watch?v=example#player'),
    url: new URL('https://rr1.googlevideo.com/videoplayback?sig=unchanged'),
    method: 'POST', body,
    requestHeaders: { Origin: 'https://nexus.test', referer: 'https://nexus.test/',
      Cookie: 'session=unchanged', 'X-Goog-Visitor-Id': 'unchanged' } };
  context.handleEngineRequest(event);
  const sent = new Headers(event.requestHeaders);
  assert.equal(sent.get('origin'), 'https://www.youtube.com');
  assert.equal(sent.get('referer'), 'https://www.youtube.com/watch?v=example');
  assert.equal(sent.get('cookie'), 'session=unchanged');
  assert.equal(sent.get('x-goog-visitor-id'), 'unchanged');
  assert.equal(event.body, body);
  assert.equal(event.url.search, '?sig=unchanged');
  assert.equal(event.method, 'POST');
});

test('API requests support Headers without duplicate context fields', () => {
  const event = { client: client('https://www.youtube.com/watch?v=example'),
    url: new URL('https://www.youtube.com/youtubei/v1/player'),
    requestHeaders: new Headers({ origin: 'https://nexus.test' }) };
  context.handleEngineRequest(event);
  assert.equal(new Headers(event.requestHeaders).get('origin'), 'https://www.youtube.com');
});

test('missing, unrelated and lookalike clients or targets are untouched', () => {
  for (const [page, target] of [
    [null, 'https://rr1.googlevideo.com/videoplayback'],
    ['https://youtube.com.attacker.test/watch', 'https://rr1.googlevideo.com/videoplayback'],
    ['https://other.test/', 'https://www.youtube.com/youtubei/v1/player'],
    ['https://www.youtube.com/watch', 'https://googlevideo.com.attacker.test/'],
    ['https://www.youtube.com/watch', 'https://other.test/'],
  ]) {
    const headers = { Origin: 'unchanged' };
    const event = { client: page ? client(page) : null, url: new URL(target), requestHeaders: headers };
    context.handleEngineRequest(event);
    assert.equal(event.requestHeaders, headers);
  }
});

test('worker registers the real request handler instead of patching the page bundle', () => {
  assert.match(worker, /engine\.addEventListener\('request', handleEngineRequest\)/);
  assert.equal(worker.includes('patchScramjetYouTubeRequestContext'), false);
});
