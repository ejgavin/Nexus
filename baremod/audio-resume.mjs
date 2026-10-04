const header = (headers, name) => new Headers(headers).get(name);
function interval(headers) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(header(headers, 'content-range') || '');
  if (!match) return null;
  const [start, end, total] = match.slice(1).map(Number);
  return [start, end, total].every(Number.isSafeInteger) && start <= end && end < total ? { start, end, total } : null;
}

// Recover an interrupted audio byte interval, not the player's playback state.
// Never concatenate a changed file, a compressed response, or an ignored Range.
export function resumableAudio(result, resume, signal) {
  const range = interval(result.headers);
  const type = header(result.headers, 'content-type') || '';
  const etag = header(result.headers, 'etag');
  const modified = header(result.headers, 'last-modified');
  const validator = etag && !/^W\//i.test(etag) ? ['etag', etag] : modified ? ['last-modified', modified] : null;
  const encoding = header(result.headers, 'content-encoding');
  if (!result.body || result.status !== 206 || !range || !/^audio\//i.test(type) || !validator || (encoding && encoding !== 'identity')) return result;
  let reader = result.body.getReader(), delivered = 0, attempts = 0, cancelled = false;
  const expected = range.end - range.start + 1;
  const body = new ReadableStream({
    async pull(controller) {
      try {
        for (;;) {
          if (cancelled) return;
          if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
          let chunk;
          try { chunk = await reader.read(); }
          catch (error) {
            if (signal?.aborted || cancelled || delivered === expected) throw error;
            chunk = { done: true };
          }
          if (cancelled) return;
          if (!chunk.done) {
            if (delivered + chunk.value.byteLength > expected) throw new Error('Audio range exceeds its declared length');
            delivered += chunk.value.byteLength;
            controller.enqueue(chunk.value);
            return;
          }
          if (delivered === expected) { controller.close(); return; }
          if (++attempts > 2) throw new Error('Audio transfer remained incomplete after two resumptions');
          await reader.cancel().catch(() => {});
          const next = await resume(range.start + delivered, range.end, validator[1]);
          if (cancelled || signal?.aborted) {
            await next.body?.cancel().catch(() => {});
            if (cancelled) return;
            throw signal.reason || new DOMException('Aborted', 'AbortError');
          }
          const nextRange = interval(next.headers);
          if (!next.body || next.status !== 206 || !nextRange || nextRange.start !== range.start + delivered || nextRange.end !== range.end || nextRange.total !== range.total || header(next.headers, validator[0]) !== validator[1] || header(next.headers, 'content-type') !== type || ![null, 'identity'].includes(header(next.headers, 'content-encoding'))) {
            await next.body?.cancel().catch(() => {});
            throw new Error('Audio resumption did not match the original byte interval');
          }
          reader = next.body.getReader();
        }
      } catch (error) {
        await reader.cancel(error).catch(() => {});
        if (!cancelled) controller.error(error);
      }
    },
    cancel(reason) { cancelled = true; return reader.cancel(reason); },
  });
  return { ...result, body };
}
