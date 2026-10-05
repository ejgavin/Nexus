// No cloning, full-file buffering, or per-chunk messages. Preserve cancellation
// and backpressure while distinguishing headers from an actual body transfer.
export function observeMediaStream(response, report, startedAt = Date.now(), inspector) {
  if (!response.body?.getReader) return response;
  const reader = response.body.getReader();
  let bytes = 0, first = true, ended = false;
  let firstByteAt = 0, lastProgressAt = 0, lastProgressBytes = 0, largestReadWaitMs = 0;
  const emit = (event, extra = {}) => {
    try { report(event, { bytes, elapsedMs: Date.now() - startedAt, ...extra }); } catch (_) {}
  };
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const readStartedAt = Date.now();
        const chunk = await reader.read();
        if (ended) return;
        largestReadWaitMs = Math.max(largestReadWaitMs, Date.now() - readStartedAt);
        if (chunk.done) {
          ended = true;
          try { inspector?.finish(); } catch (_) {}
          emit('complete');
          reader.releaseLock();
          controller.close();
          return;
        }
        bytes += chunk.value.byteLength;
        try { inspector?.feed(chunk.value); } catch (_) {}
        const now = Date.now();
        if (first) {
          first = false;
          firstByteAt = lastProgressAt = now;
          lastProgressBytes = bytes;
          emit('first-byte');
        } else if (now - lastProgressAt >= 15000) {
          // Measure delivery while the player consumes the stream. No timer,
          // extra fetch, preload, or retained chunks; at most four updates/min.
          emit('progress', {
            transferMs: now - firstByteAt,
            bytesPerSecond: Math.round((bytes - lastProgressBytes) * 1000 / (now - lastProgressAt)),
            largestReadWaitMs,
          });
          lastProgressAt = now;
          lastProgressBytes = bytes;
          largestReadWaitMs = 0;
        }
        controller.enqueue(chunk.value);
      } catch (error) {
        if (ended) return;
        ended = true;
        emit('failed', { name: error.name, message: error.message });
        reader.releaseLock();
        controller.error(error);
      }
    },
    cancel(reason) {
      ended = true;
      emit('cancelled');
      return reader.cancel(reason).finally(() => reader.releaseLock());
    },
  }, { highWaterMark: 0 });
  return { ...response, body };
}
