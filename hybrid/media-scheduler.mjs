// Bound simultaneous segment transfers, not entire movies or live playlists.
// No shared response bodies, full-file buffering, prefetching or automatic retries.
export function isMediaSegment(remote, method) {
  if (method !== 'GET') return false;
  if (/\.(?:ts|mts|m2ts|m4s|aac)$/i.test(remote.pathname)) return true;
  // "chunks" is also the standard name for application JS bundles. Never
  // put those imports/preloads in the body-lifetime media semaphore: their
  // graph can otherwise wait for slots held by other pending imports.
  // Extensionless media gateways remain supported, regardless of query names.
  if (/\.[^/]+$/.test(remote.pathname)) return false;
  return /\/(?:media|segments?|chunks?)(?:\/|$)/i.test(remote.pathname);
}

export class MediaScheduler {
  constructor({ limit = 4, now = Date.now, delay = setTimeout, clear = clearTimeout } = {}) {
    Object.assign(this, { limit, now, delay, clear });
    this.origins = new Map();
  }
  acquire(origin, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    let state = this.origins.get(origin);
    if (!state) {
      for (const [key, entry] of this.origins) {
        if (!entry.active && !entry.queue.length && entry.until <= this.now()) this.origins.delete(key);
      }
      // Fail open at the bookkeeping limit, rather than retaining unlimited origins.
      if (this.origins.size >= 64) return Promise.resolve(() => {});
      state = { active: 0, queue: [], until: 0, timer: null, limit: this.limit };
      this.origins.set(origin, state);
    }
    if (state.queue.length >= 64) return Promise.reject(new Error('Too many queued media segments'));
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal };
      entry.abort = () => {
        const index = state.queue.indexOf(entry);
        if (index !== -1) state.queue.splice(index, 1);
        signal.removeEventListener('abort', entry.abort);
        reject(signal.reason || new DOMException('Aborted', 'AbortError'));
        this.drain(state);
      };
      signal?.addEventListener('abort', entry.abort, { once: true });
      state.queue.push(entry);
      this.drain(state);
    });
  }
  drain(state) {
    if (state.timer !== null) { this.clear(state.timer); state.timer = null; }
    const wait = state.until - this.now();
    if (wait > 0) {
      if (state.queue.length) state.timer = this.delay(() => { state.timer = null; this.drain(state); }, Math.min(wait, 2147483647));
      return;
    }
    while (state.queue.length && state.active < state.limit) {
      const entry = state.queue.shift();
      entry.signal?.removeEventListener('abort', entry.abort);
      state.active++;
      let released = false;
      entry.resolve(() => {
        if (released) return;
        released = true;
        state.active--;
        this.drain(state);
      });
    }
  }
  rateLimited(origin, headers) {
    const state = this.origins.get(origin);
    if (!state) return 0;
    const retry = new Headers(headers).get('retry-after');
    const seconds = retry !== null && /^\d+(?:\.\d+)?$/.test(retry.trim()) ? Number(retry) : NaN;
    const parsed = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retry || '') - this.now();
    // Honor Retry-After without retrying the rejected request. Long delays are
    // retained as timestamps, not buffered bodies or a chain of pending fetches.
    const wait = Number.isFinite(parsed) && parsed >= 0 ? parsed : 1000;
    state.until = Math.max(state.until, this.now() + wait);
    state.limit = 1;
    this.drain(state);
    return wait;
  }
}

export function releaseWithBody(response, release, signal) {
  if (!response.body?.getReader) { release(); return response; }
  const reader = response.body.getReader();
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    signal?.removeEventListener('abort', abort);
    release();
  };
  const abort = () => { finish(); reader.cancel(signal.reason).catch(() => {}).finally(() => reader.releaseLock()); };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const body = new ReadableStream({
    async pull(controller) {
      try {
        if (ended) { controller.close(); return; }
        const value = await reader.read();
        if (value.done) { finish(); reader.releaseLock(); controller.close(); }
        else controller.enqueue(value.value);
      } catch (error) { finish(); reader.releaseLock(); controller.error(error); }
    },
    cancel(reason) { finish(); return reader.cancel(reason).finally(() => reader.releaseLock()); },
  }, { highWaterMark: 0 });
  return { ...response, body };
}
