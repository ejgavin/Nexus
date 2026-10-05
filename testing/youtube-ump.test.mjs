import test from 'node:test';
import assert from 'node:assert/strict';
import { createUmpObserver } from '../hybrid/youtube-ump.mjs';
import { requestLooksLikeMedia } from '../httpbridge/index.mjs';
import { observeMediaStream } from '../hybrid/media-stream.mjs';
test('SABR POSTs are media; arbitrary POSTs are not', () => {
  assert.equal(requestLooksLikeMedia(new URL('https://rr1.googlevideo.com/videoplayback'), {}, 'POST'), true);
  assert.equal(requestLooksLikeMedia(new URL('https://example.com/videoplayback'), {}, 'POST'), false);
});
test('UMP diagnostics decode control codes across chunks without retaining payloads', () => {
  const events = [], observer = createUmpObserver((event, details) => events.push({ event, details }));
  const data = [58, 2, 8, 3, 44, 7, 10, 3, 65, 66, 67, 16, 7, 46, 0];
  for (const byte of data) observer.feed(Uint8Array.of(byte));
  observer.finish();
  assert.deepEqual(events, [
    { event: 'protection-status', details: { status: 3 } },
    { event: 'server-error', details: { code: 7 } },
    { event: 'reload-requested', details: {} },
    { event: 'summary', details: { parts: 3, partCounts: {44:1,46:1,58:1}, incomplete:false, capped:false } },
  ]);
});
test('large media payloads and multi-byte lengths are skipped, not buffered', () => {
  const events = [], observer = createUmpObserver((event, details) => events.push({event,details}));
  observer.feed(Uint8Array.of(21, 128, 16)); // 1024-byte part
  observer.feed(new Uint8Array(1024));
  observer.feed(Uint8Array.of(58,2,8,1));
  observer.finish();
  assert.equal(events[0].details.status, 1);
  assert.equal(events[1].details.parts, 2);
  assert.equal(events[1].details.incomplete, false);
});
test('protocol observation preserves exact bytes and backpressure', async () => {
  const events = [], bytes = Uint8Array.of(58,2,8,1), chunks = [bytes];
  let reads=0;
  const body = new ReadableStream({pull(controller){ reads++; if(chunks.length) controller.enqueue(chunks.shift()); else controller.close(); }},{highWaterMark:0});
  const result = observeMediaStream({body,status:200,headers:{'content-type':'application/vnd.yt-ump'}},()=>{},Date.now(),createUmpObserver((event,details)=>events.push({event,details})));
  assert.equal(reads,0);
  const reader=result.body.getReader();
  assert.equal((await reader.read()).value,bytes);
  assert.equal(reads,1);
  assert.equal((await reader.read()).done,true);
  assert.equal(events[0].details.status,1);
  assert.equal(result.status,200);
});
