import test from 'node:test';
import assert from 'node:assert/strict';
import { resumableAudio, resumableMedia } from '../baremod/audio-resume.mjs';
const make = (text, start = 0, extra = {}) => ({ status: 206, headers: { 'content-type': 'audio/flac', 'content-range': `bytes ${start}-5/6`, etag: '"song"', ...extra }, body: new Response(text).body });
test('truncated audio resumes from the missing byte without duplication', async () => {
  const calls = [];
  const result = resumableAudio(make('abc'), async (...args) => { calls.push(args); return make('def', 3); });
  assert.equal(await new Response(result.body).text(), 'abcdef');
  assert.deepEqual(calls, [[3, 5, '"song"']]);
});
test('healthy audio has no extra requests', async () => {
  assert.equal(await new Response(resumableAudio(make('abcdef'), () => { throw new Error('extra request'); }).body).text(), 'abcdef');
});
test('changed files and ignored ranges fail safely', async () => {
  for (const next of [make('def', 3, { etag: '"changed"' }), make('abcdef'), { ...make('abcdef'), status: 200 }]) {
    await assert.rejects(new Response(resumableAudio(make('abc'), async () => next).body).text(), /did not match/);
  }
});

test('rejected recovery reports the actual metadata without exposing validators', async () => {
  const events = [];
  const result = resumableMedia(make('abc'), async () => make('def', 3, { etag: '"changed"' }), undefined,
    { onEvent(event, details) { events.push({ event, details }); } });
  await assert.rejects(new Response(result.body).text(), /did not match/);
  const rejected = events.find(e => e.event === 'resume-rejected').details;
  assert.equal(rejected.expectedRange, 'bytes 3-5/6');
  assert.equal(rejected.receivedRange, 'bytes 3-5/6');
  assert.equal(rejected.validatorMatched, false);
  assert.equal(JSON.stringify(rejected).includes('changed'), false);
});
test('repeated truncation is bounded; cancelled playback is not restarted', async () => {
  let calls = 0;
  await assert.rejects(new Response(resumableAudio(make(''), async () => { calls++; return make(''); }).body).text(), /two resumptions/);
  assert.equal(calls, 2);
  calls = 0;
  await resumableAudio(make('abc'), async () => { calls++; return make('def', 3); }).body.cancel();
  assert.equal(calls, 0);
});
test('non-audio, compressed, and unvalidated streams stay untouched', () => {
  for (const extra of [{ etag: '' }, { 'content-type': 'video/mp4' }, { 'content-encoding': 'gzip' }]) {
    const initial = make('abc', 0, extra);
    assert.equal(resumableAudio(initial, () => {}), initial);
  }
});

test('a transient recovery fetch failure retries the SAME missing bytes within the existing budget', async () => {
  const calls = [];
  const result = resumableAudio(make('abc'), async (...args) => {
    calls.push(args);
    if (calls.length === 1) throw new TypeError('Failed to fetch');
    return make('def', 3);
  });
  assert.equal(await new Response(result.body).text(), 'abcdef');
  assert.deepEqual(calls, [[3, 5, '"song"'], [3, 5, '"song"']]);
});

test('recovery fetch failures cannot create an unbounded retry loop', async () => {
  let calls = 0;
  await assert.rejects(new Response(resumableAudio(make('abc'), async () => {
    calls++; throw new TypeError('Failed to fetch');
  }).body).text(), /two resumptions/);
  assert.equal(calls, 2);
});

test('non-network recovery errors are not replayed', async () => {
  let calls = 0;
  await assert.rejects(new Response(resumableAudio(make('abc'), async () => {
    calls++; throw new Error('upstream refused this range');
  }).body).text(), /upstream refused/);
  assert.equal(calls, 1);
});

test('cancelling during reconnect backoff releases the wait without another fetch', async () => {
  let calls = 0, failed;
  const failure = new Promise(resolve => { failed = resolve; });
  const result = resumableMedia(make('abc'), async () => {
    calls++; throw new TypeError('Failed to fetch');
  }, undefined, { onEvent(event) { if (event === 'resume-failed') failed(); } });
  const reader = result.body.getReader();
  await reader.read();
  const pending = reader.read();
  await failure;
  await reader.cancel('different track');
  assert.equal((await pending).done, true);
  assert.equal(calls, 1);
});
