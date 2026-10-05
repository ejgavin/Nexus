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
  return resumableMedia(result, resume, signal, { audioOnly: true, stallTimeoutMs: 0 });
}

// Stream through with backpressure; only validated, byte-addressable media can
// resume. Playlists, live streams and changed files must never be concatenated.
export function resumableMedia(result, resume, signal, options = {}) {
  let range = interval(result.headers);
  const type = header(result.headers, 'content-type') || '';
  const etag = header(result.headers, 'etag');
  const modified = header(result.headers, 'last-modified');
  const validator = etag && !/^W\//i.test(etag) ? ['etag', etag] : modified ? ['last-modified', modified] : null;
  const encoding = header(result.headers, 'content-encoding');
  const mediaType = options.audioOnly ? /^audio\//i.test(type) : /^(audio\/|video\/|application\/(ogg|octet-stream)\b)/i.test(type);
  if (!options.audioOnly && result.status === 200 && /^bytes$/i.test(header(result.headers, 'accept-ranges') || '')) {
    const size = Number(header(result.headers, 'content-length'));
    if (Number.isSafeInteger(size) && size > 0) range = { start: 0, end: size - 1, total: size };
  }
  if (!result.body || ![200, 206].includes(result.status) || !range || !mediaType || !validator || (encoding && encoding !== 'identity')) return result;
  let reader = result.body.getReader(), delivered = 0, attempts = 0, cancelled = false;
  const expected = range.end - range.start + 1;
  const stallTimeoutMs = options.stallTimeoutMs ?? (/^video\//i.test(type) ? 15000 : 0);
  // Audio decoders do not consume evenly. A small byte-counted queue lets the
  // TCP download continue across those gaps instead of closing its receive
  // window after every frame. Never use an unbounded full-track preload.
  const readAheadBytes = Number.isSafeInteger(options.readAheadBytes)
    ? Math.max(0, Math.min(options.readAheadBytes, 1024 * 1024)) : 0;
  const notify = (event, details) => { try { options.onEvent?.(event, details); } catch (_) {} };
  let readTimer, retryTimer, finishRetry;
  function waitForReconnect() {
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(retryTimer);
        signal?.removeEventListener('abort', finish);
        finishRetry = null;
        resolve();
      };
      finishRetry = finish;
      signal?.addEventListener('abort', finish, { once: true });
      retryTimer = setTimeout(finish, 500);
    });
  }
  function read() {
    if (!stallTimeoutMs) return reader.read();
    // Time only a pending consumer read, never a paused/backpressured player.
    return Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        readTimer = setTimeout(() => reject(new DOMException('Media body stopped delivering bytes', 'TimeoutError')), stallTimeoutMs);
      }),
    ]).finally(() => { clearTimeout(readTimer); });
  }
  const body = new ReadableStream({
    async pull(controller) {
      try {
        for (;;) {
          if (cancelled) return;
          if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
          let chunk;
          try { chunk = await read(); }
          catch (error) {
            if (signal?.aborted || cancelled || delivered === expected) throw error;
            notify('interrupted', { reason: error.name || 'Error', bytesReceived: delivered, expectedBytes: expected });
            chunk = { done: true };
          }
          if (cancelled) return;
          if (!chunk.done) {
            if (delivered + chunk.value.byteLength > expected) throw new Error('Audio range exceeds its declared length');
            delivered += chunk.value.byteLength;
            controller.enqueue(chunk.value);
            return;
          }
          if (delivered === expected) { reader.releaseLock(); controller.close(); return; }
          const previousReader = reader;
          previousReader.cancel().catch(() => {}).finally(() => previousReader.releaseLock());
          let next;
          for (;;) {
            if (++attempts > 2) throw new Error('Media transfer remained incomplete after two resumptions');
            notify('resume', { attempt: attempts, start: range.start + delivered, end: range.end, bytesReceived: delivered });
            try {
              next = await resume(range.start + delivered, range.end, validator[1]);
              break;
            } catch (error) {
              if (cancelled) return;
              if (signal?.aborted) throw signal.reason || error;
              // A transient fetch failure during recovery used to permanently
              // kill the decoder even when the next request could succeed.
              // Share the existing TWO-request budget; never retry invalid
              // ranges, changed files, HTTP rejection, or user cancellation.
              if (!['TypeError', 'TimeoutError'].includes(error?.name)) throw error;
              notify('resume-failed', { attempt: attempts, start: range.start + delivered, reason: error.name, message: error.message });
              if (cancelled) return;
              if (attempts < 2) {
                // Do not immediately reuse a connection that just failed.
                // Cancellation must release this wait without another fetch.
                await waitForReconnect();
                if (cancelled) return;
                if (signal?.aborted) throw signal.reason || error;
              }
            }
          }
          if (cancelled || signal?.aborted) {
            await next.body?.cancel().catch(() => {});
            if (cancelled) return;
            throw signal.reason || new DOMException('Aborted', 'AbortError');
          }
          const nextRange = interval(next.headers);
          if (!next.body || next.status !== 206 || !nextRange || nextRange.start !== range.start + delivered || nextRange.end !== range.end || nextRange.total !== range.total || header(next.headers, validator[0]) !== validator[1] || header(next.headers, 'content-type') !== type || ![null, 'identity'].includes(header(next.headers, 'content-encoding'))) {
            notify('resume-rejected', {
              attempt: attempts, status: next.status,
              expectedRange: `bytes ${range.start + delivered}-${range.end}/${range.total}`,
              receivedRange: header(next.headers, 'content-range'),
              validatorMatched: header(next.headers, validator[0]) === validator[1],
              expectedContentType: type, receivedContentType: header(next.headers, 'content-type'),
              contentEncoding: header(next.headers, 'content-encoding'), hasBody: !!next.body,
            });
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
    cancel(reason) {
      cancelled = true; clearTimeout(readTimer); finishRetry?.();
      // During a resumption the previous reader may already be released.
      return reader.cancel(reason).catch(() => {}).finally(() => reader.releaseLock());
    },
  }, { highWaterMark: readAheadBytes, size: chunk => chunk.byteLength });
  return { ...result, body };
}
