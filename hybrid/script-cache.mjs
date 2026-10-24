// Per-transport, memory-bounded cache of explicitly public fingerprinted assets.
// No documents, APIs, credentials, media, failed transfers or private responses.
export function scriptCacheKey(url, method, body, headers) {
  if (method !== 'GET' || body != null || !/\.(?:m?js|css|wasm|woff2?|png|jpe?g|webp|avif|svg)$/i.test(url.pathname) ||
      !/(?:\/_app\/immutable\/|[.\/-][a-zA-Z0-9_-]{8,}\.(?:m?js|css|wasm|woff2?|png|jpe?g|webp|avif|svg)$)/.test(url.pathname)) return null;
  const h = new Headers(headers);
  if (['authorization', 'range'].some(name => h.has(name)) || h.get('cookie') ||
      /no-cache|no-store|max-age\s*=\s*0/i.test(h.get('cache-control') || '')) return null;
  return JSON.stringify([url.href, [...h.entries()].sort()]);
}

export class ScriptCache {
  constructor({ maxBytes = 16 * 1024 * 1024, maxEntryBytes = 2 * 1024 * 1024, maxEntries = 64, shareWaitMs = 1000 } = {}) {
    this.entries = new Map(); this.pending = new Map(); this.bytes = 0; this.pendingBytes = 0;
    this.maxBytes = maxBytes; this.maxEntryBytes = maxEntryBytes; this.maxEntries = maxEntries;
    this.shareWaitMs = shareWaitMs;
  }
  remove(key) { const old = this.entries.get(key); if (old) this.bytes -= old.bytes.byteLength; this.entries.delete(key); }
  async request(key, load, signal) {
    if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
    const cached = this.get(key);
    if (cached) return cached;
    const pending = this.pending.get(key);
    if (pending) {
      // Followers wait for the owner's complete bounded snapshot, never tee
      // the stream (a slow consumer could otherwise buffer unlimited bytes).
      let listener, timer;
      try {
        const ready = Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, this.shareWaitMs); })]);
        await (signal ? Promise.race([ready, new Promise((_, reject) => {
          listener = () => reject(signal.reason || new DOMException('Aborted', 'AbortError'));
          signal.addEventListener('abort', listener, { once: true });
        })]) : ready);
      } finally { clearTimeout(timer); if (listener) signal.removeEventListener('abort', listener); }
      if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
      const shared = this.get(key);
      if (shared) return shared;
      // A private, oversized, interrupted or uncacheable reply must not be
      // shared. Each remaining consumer performs its own normal request.
      return load(signal);
    }
    if (this.pending.size >= 64) return load(signal);
    let resolve;
    const done = new Promise(r => { resolve = r; });
    this.pending.set(key, done);
    const settle = () => { if (this.pending.get(key) === done) this.pending.delete(key); resolve(); };
    try { return this.capture(key, await load(signal), settle); }
    catch (error) { settle(); throw error; }
  }
  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.until <= Date.now()) { this.remove(key); return null; }
    this.entries.delete(key); this.entries.set(key, entry);
    return { ...entry.response, headers: { ...entry.response.headers }, body: entry.bytes.slice() };
  }
  capture(key, response, settled = () => {}) {
    const headers = new Headers(response.headers);
    const policy = headers.get('cache-control') || '';
    const age = /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(policy);
    const remainingSeconds = age ? Math.max(0, Number(age[1]) - (Number(headers.get('age')) || 0)) : 0;
    if (response.status !== 200 || !/\bpublic\b/i.test(policy) || remainingSeconds <= 0 ||
        /\b(?:private|no-store|no-cache)\b/i.test(policy) || headers.has('set-cookie') || headers.get('vary')?.includes('*') ||
        Number(headers.get('content-length')) > this.maxEntryBytes || !response.body?.getReader) { settled(); return response; }
    if (!/^(?:text\/(?:javascript|css)|application\/(?:javascript|x-javascript|ecmascript|wasm|font-woff)|font\/woff2?|image\/(?:png|jpeg|webp|avif|svg\+xml))(?:\s*;|$)/i.test(headers.get('content-type') || '')) { settled(); return response; }
    const reader = response.body.getReader();
    const chunks = []; let size = 0, retained = 0, retain = true;
    const cache = this;
    function releaseChunks() { cache.pendingBytes -= retained; retained = 0; chunks.length = 0; }
    const metadata = { ...response, headers: Object.fromEntries(headers.entries()) };
    delete metadata.body;
    return { ...response, body: new ReadableStream({
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (done) {
            reader.releaseLock();
            if (retain) {
              const bytes = new Uint8Array(size); let offset = 0;
              for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
              releaseChunks();
              cache.remove(key);
              while (cache.entries.size && (cache.entries.size >= cache.maxEntries || cache.bytes + size > cache.maxBytes)) cache.remove(cache.entries.keys().next().value);
              if (size <= cache.maxBytes && cache.maxEntries > 0) {
                cache.entries.set(key, { response: metadata, bytes, until: Date.now() + Math.min(remainingSeconds, 3600) * 1000 }); cache.bytes += size;
              }
            }
            settled(); controller.close(); return;
          }
          size += value.byteLength;
          if (size > cache.maxEntryBytes || cache.pendingBytes + value.byteLength > cache.maxBytes) { retain = false; releaseChunks(); settled(); }
          if (retain) { chunks.push(value.slice()); retained += value.byteLength; cache.pendingBytes += value.byteLength; }
          controller.enqueue(value);
        } catch (error) { releaseChunks(); settled(); reader.releaseLock(); controller.error(error); }
      },
      cancel(reason) { releaseChunks(); settled(); return reader.cancel(reason).finally(() => reader.releaseLock()); },
    }) };
  }
}
