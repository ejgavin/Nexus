import test from 'node:test';
import assert from 'node:assert/strict';
import { observeMediaStream } from '../hybrid/media-stream.mjs';

test('slow media delivery records bounded progress without draining or retaining a body', async () => {
  const originalNow = Date.now;
  let now = 1000, sourceReads = 0;
  Date.now = () => now;
  try {
    const events = [];
    const source = new ReadableStream({ pull(controller) {
      sourceReads++;
      if (sourceReads <= 40) controller.enqueue(new Uint8Array([sourceReads]));
      else controller.close();
    } }, { highWaterMark: 0 });
    const response = observeMediaStream({ body: source }, (event, details) => events.push({ event, details }), now);
    assert.equal(sourceReads, 0);
    const reader = response.body.getReader();
    for (let i = 0; i < 40; i++) {
      now += 1000;
      const chunk = await reader.read();
      assert.equal(chunk.value[0], i + 1);
    }
    assert.equal(events.filter(e => e.event === 'first-byte').length, 1);
    const progress = events.filter(e => e.event === 'progress');
    assert.equal(progress.length, 2);
    assert.equal(progress[0].details.bytes, 16);
    assert.equal(progress[0].details.bytesPerSecond, 1);
    assert.equal(sourceReads, 40);
    await reader.cancel();
    assert.equal(events.at(-1).event, 'cancelled');
  } finally { Date.now = originalNow; }
});
