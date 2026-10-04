import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const root = process.env.NEXUS_BACKEND_PATH;
test('media transport headers preserve source metadata and do not modify HTML or failures', { skip: !root }, () => {
  const { prepareMediaResponse } = require(root + '/bare-media-stream.js');
  const res = { getHeader() {} };
  for (const type of ['audio/flac', 'video/mp4', 'application/octet-stream']) {
    const metadata = JSON.stringify({ 'Content-Type': type, 'Content-Range': 'bytes 0-2/3', ETag: '"track"' });
    const headers = { 'x-bare-status': '206', 'x-bare-headers': metadata };
    assert.equal(prepareMediaResponse(res, 200, headers), true);
    assert.equal(headers['content-type'], 'application/octet-stream');
    assert.equal(headers['cache-control'], 'no-store, no-transform');
    assert.equal(headers['x-bare-headers'], metadata);
  }
  for (const [status, type] of [['403', 'audio/flac'], ['200', 'text/html'], ['200', 'text/event-stream']]) {
    const headers = { 'x-bare-status': status, 'x-bare-headers': JSON.stringify({ 'content-type': type }) };
    const original = { ...headers };
    assert.equal(prepareMediaResponse(res, 200, headers), false);
    assert.deepEqual(headers, original);
  }
  const raw = JSON.stringify({ 'content-type': 'audio/flac' });
  const split = { 'x-bare-status': '200', 'x-bare-headers-1': ';' + raw.slice(15), 'x-bare-headers-0': ';' + raw.slice(0, 15) };
  assert.equal(prepareMediaResponse(res, 200, split), true);
});
