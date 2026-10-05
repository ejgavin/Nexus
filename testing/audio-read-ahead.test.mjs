import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { resumableMedia } from '../baremod/audio-resume.mjs';

function fixture(chunkSize = 16384, total = 2 * 1024 * 1024, options = {}) {
  let reads = 0, cancelled = false, resumes = 0;
  const input = {
    status: 206,
    headers: { 'content-type': 'audio/flac', 'content-range': `bytes 0-${total - 1}/${total}`, etag: '"track"' },
    body: new ReadableStream({
      pull(c) {
        const offset = reads++ * chunkSize;
        if (offset >= total) { c.close(); return; }
        c.enqueue(new Uint8Array(Math.min(chunkSize, total - offset)).fill(offset / chunkSize % 256));
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }),
  };
  const result = resumableMedia(input, () => { resumes++; throw new Error('unexpected extra request'); }, undefined, options);
  return { input, result, get reads() { return reads; }, get cancelled() { return cancelled; }, get resumes() { return resumes; } };
}

test('audio fills a byte-counted queue ahead of the decoder, then stops', async () => {
  for (const chunkSize of [1024, 16384]) {
    const f = fixture(chunkSize, undefined, { readAheadBytes: 512 * 1024 });
    await turn();
    assert.equal(f.reads * chunkSize, 512 * 1024);
    await turn();
    assert.equal(f.reads * chunkSize, 512 * 1024);
    assert.equal(f.resumes, 0);
    await f.result.body.cancel();
    assert.equal(f.cancelled, true);
  }
});

test('paused consumption refills only the bounded queue; bytes and headers remain identical', async () => {
  const f = fixture(16384, 1024 * 1024, { readAheadBytes: 256 * 1024 });
  const reader = f.result.body.getReader();
  await turn();
  const first = await reader.read();
  assert.equal(first.value[0], 0);
  await turn();
  assert.equal(f.reads, 17);
  await turn();
  assert.equal(f.reads, 17);
  let bytes = first.value.length, index = 1;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    assert.ok(value.every(byte => byte === index % 256), 'chunks remain ordered');
    index++;
    bytes += value.length;
  }
  assert.equal(bytes, 1024 * 1024);
  assert.equal(f.resumes, 0);
  assert.equal(f.result.status, 206);
  assert.equal(f.result.headers, f.input.headers);
});

test('cancelling queued audio stops upstream reads and does not resume playback', async () => {
  const f = fixture(16384, undefined, { readAheadBytes: 512 * 1024 });
  await turn();
  const reads = f.reads;
  await f.result.body.cancel('track changed');
  await turn();
  assert.equal(f.reads, reads);
  assert.equal(f.cancelled, true);
  assert.equal(f.resumes, 0);
});

test('default remains demand-driven and excessively large targets are capped', async () => {
  const demand = fixture();
  await turn();
  assert.equal(demand.reads, 0);
  await demand.result.body.cancel();
  const capped = fixture(16384, undefined, { readAheadBytes: 100 * 1024 * 1024 });
  await turn();
  assert.equal(capped.reads * 16384, 1024 * 1024);
  await capped.result.body.cancel();
});
