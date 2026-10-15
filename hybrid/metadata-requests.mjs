// Share only overlapping metadata lookups, never completed results or media.
// Each consumer gets its own bytes; one cancelled search cannot cancel another.
export class MetadataRequests {
  constructor() { this.pending = new Map(); }
  async request(key, load, signal) {
    if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
    let entry = this.pending.get(key);
    let owner = false;
    if (!entry) {
      if (this.pending.size >= 32 && !entry) return load(signal);
      owner = true;
      entry = { controller: new AbortController(), users: 0 };
      this.pending.set(key, entry);
      entry.promise = this.snapshot(load, entry.controller.signal, key).finally(() => {
        entry.settled = true;
        if (this.pending.get(key) === entry) this.pending.delete(key);
      });
    }
    entry.users++;
    let listener;
    try {
      const value = await (signal ? Promise.race([entry.promise, new Promise((_, reject) => {
        listener = () => reject(signal.reason || new DOMException('Aborted', 'AbortError'));
        signal.addEventListener('abort', listener, { once: true });
      })]) : entry.promise);
      if (!value.bytes) return owner ? value.response : load(signal);
      return { ...value.response, headers: { ...value.response.headers }, body: value.bytes.slice() };
    } finally {
      signal?.removeEventListener('abort', listener);
      if (--entry.users === 0) {
        if (this.pending.get(key) === entry) this.pending.delete(key);
        if (!entry.settled) entry.controller.abort();
      }
    }
  }
  async snapshot(load, signal) {
    const response = await load(signal);
    const headers = new Headers(response.headers);
    const limit = 512 * 1024;
    if (response.status !== 200 || (this.canSnapshot && !this.canSnapshot(response, headers)) ||
        !(this.contentTypePattern || /\bjson\b/i).test(headers.get('content-type') || '') ||
        Number(headers.get('content-length')) > limit || !response.body?.getReader) return { response };
    const reader = response.body.getReader();
    const chunks = []; let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value); size += value.byteLength;
        if (size > limit) {
          // Return all consumed bytes to the owner, followed by the untouched
          // remainder. Followers use independent requests for large responses.
          let index = 0;
          return { response: { ...response, body: new ReadableStream({
            async pull(controller) {
              if (index < chunks.length) return controller.enqueue(chunks[index++]);
              try {
                const next = await reader.read();
                if (next.done) { reader.releaseLock(); controller.close(); }
                else controller.enqueue(next.value);
              } catch (error) { reader.releaseLock(); controller.error(error); }
            },
            cancel(reason) { return reader.cancel(reason).finally(() => reader.releaseLock()); },
          }) } };
        }
      }
      reader.releaseLock();
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return { response, bytes };
    } catch (error) { await reader.cancel(error).catch(() => {}); reader.releaseLock(); throw error; }
  }
}

export function metadataKey(remote, method, body, headers) {
  // Search/provider metadata only. No signed audio, ranges, mutations or SSE.
  if (method !== 'GET' || body != null || remote.hostname !== 'tracks.monochrome.st' ||
      !/^\/search\//.test(remote.pathname)) return null;
  const normalized = new Headers(headers);
  if (normalized.has('range') || /event-stream/i.test(normalized.get('accept') || '')) return null;
  return JSON.stringify([remote.href, [...normalized.entries()]]);
}
