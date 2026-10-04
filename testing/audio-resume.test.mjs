import test from 'node:test';
import assert from 'node:assert/strict';
import { resumableAudio } from '../baremod/audio-resume.mjs';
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
