// No cloning, full-file buffering, or per-chunk messages. Preserve cancellation
// and backpressure while distinguishing headers from an actual body transfer.
export function observeMediaStream(response, report, startedAt = Date.now()) {
  if (!response.body?.getReader) return response;
  const reader = response.body.getReader();
  let bytes = 0, first = true, ended = false;
  const emit = (event, extra = {}) => {
    try { report(event, { bytes, elapsedMs: Date.now() - startedAt, ...extra }); } catch (_) {}
  };
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (ended) return;
        if (chunk.done) {
          ended = true;
          emit('complete');
          reader.releaseLock();
          controller.close();
          return;
        }
        bytes += chunk.value.byteLength;
        if (first) { first = false; emit('first-byte'); }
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
