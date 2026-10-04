import test from 'node:test';
import assert from 'node:assert/strict';
import { resumableMedia } from '../baremod/audio-resume.mjs';
import { observeMediaStream } from '../hybrid/media-stream.mjs';

const make = (text, start = 0, extra = {}) => ({ status: 206,
  headers: { 'content-type': 'video/mp4', 'content-range': `bytes ${start}-5/6`, etag: '"video"', ...extra },
  body: new Response(text).body });

test('truncated video continues at the exact missing byte', async () => {
  const calls = [];
  const result = resumableMedia(make('abc'), async (...args) => { calls.push(args); return make('def', 3); });
  assert.equal(await new Response(result.body).text(), 'abcdef');
  assert.deepEqual(calls, [[3, 5, '"video"']]);
});
test('healthy MP4, WebM, MPEG-TS, Ogg and audio need no extra requests', async () => {
  for (const type of ['video/mp4', 'video/webm', 'video/mp2t', 'application/ogg', 'audio/flac']) {
    const response = resumableMedia(make('abcdef', 0, { 'content-type': type }), () => { throw new Error('extra request'); });
    assert.equal(await new Response(response.body).text(), 'abcdef');
  }
});
test('full video can resume only with a length, validator and range support', async () => {
  const initial = { ...make('abc'), status: 200, headers: {
    'content-type': 'video/mp4', 'content-length': '6', 'accept-ranges': 'bytes', etag: '"video"',
  } };
  assert.equal(await new Response(resumableMedia(initial, async () => make('def', 3)).body).text(), 'abcdef');
  delete initial.headers['accept-ranges'];
  assert.equal(resumableMedia(initial, () => {}), initial);
});
test('changed files, incorrect ranges, compression and mismatched MIME fail safely', async () => {
  for (const extra of [{ etag: '"changed"' }, { 'content-type': 'video/webm' }, { 'content-encoding': 'gzip' }, { 'content-range': 'bytes 2-5/6' }]) {
    await assert.rejects(new Response(resumableMedia(make('abc'), async () => make('def', 3, extra)).body).text(), /did not match/);
  }
});
test('unvalidated media and live playlists are never spliced or retried', () => {
  for (const extra of [{ etag: '' }, { 'content-type': 'application/vnd.apple.mpegurl' }, { 'content-encoding': 'gzip' }]) {
    const initial = make('abc', 0, extra);
    assert.equal(resumableMedia(initial, () => {}), initial);
  }
});
test('a stalled pending read resumes; an idle consumer has no stall deadline', async () => {
  let cancelled = 0, calls = 0;
  const initial = make('');
  initial.body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('abc')); }, cancel() { cancelled++; } });
  const events = [];
  const result = resumableMedia(initial, async () => { calls++; return make('def', 3); }, null,
    { stallTimeoutMs: 10, onEvent: (event) => events.push(event) });
  const reader = result.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'abc');
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'def');
  assert.equal((await reader.read()).done, true);
  assert.equal(calls, 1); assert.equal(cancelled, 1);
  assert.deepEqual(events, ['interrupted', 'resume']);
  calls = 0;
  const pausedInitial = make('');
  pausedInitial.body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('abc')); } });
  const paused = resumableMedia(pausedInitial, async () => { calls++; }, null, { stallTimeoutMs: 5 });
  const pausedReader = paused.body.getReader();
  await pausedReader.read();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls, 0);
  await pausedReader.cancel();
});
test('cancellation during recovery discards the next body and never restarts playback', async () => {
  let resolve, discarded = false;
  const result = resumableMedia(make('abc'), () => new Promise(r => { resolve = r; }));
  const reader = result.body.getReader();
  await reader.read();
  const pending = reader.read();
  while (!resolve) await new Promise(r => setTimeout(r, 1));
  await reader.cancel();
  const next = make('def', 3);
  next.body = new ReadableStream({ cancel() { discarded = true; } });
  resolve(next);
  await pending;
  await new Promise(r => setTimeout(r, 0));
  assert.equal(discarded, true);
});
test('diagnostics do not drain an idle stream and preserve bytes and cancellation', async () => {
  let reads = 0, cancelled = false;
  const events = [];
  const original = new ReadableStream({ pull(c) { reads++; c.enqueue(new Uint8Array([7, 8])); }, cancel() { cancelled = true; } }, { highWaterMark: 0 });
  const result = observeMediaStream({ body: original }, (event, details) => events.push({ event, details }));
  await new Promise(r => setTimeout(r, 5));
  assert.equal(reads, 0);
  const reader = result.body.getReader();
  assert.deepEqual([...((await reader.read()).value)], [7, 8]);
  await reader.cancel();
  assert.equal(cancelled, true);
  assert.deepEqual(events.map(e => e.event), ['first-byte', 'cancelled']);
  assert.equal(events[1].details.bytes, 2);
});
