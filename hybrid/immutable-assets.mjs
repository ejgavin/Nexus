import { MetadataRequests } from './metadata-requests.mjs';

function lifetimeOf(headers) {
  const policy = headers.get('cache-control') || '';
  const age = Number(headers.get('age') || 0);
  const match = /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(policy);
  if (!match || /\b(?:no-store|no-cache|private)\b/i.test(policy) || headers.has('set-cookie') ||
      headers.get('vary')?.trim() === '*' || !Number.isFinite(age)) return 0;
  return Math.min(300000, Math.max(0, Number(match[1]) - Math.max(0, age)) * 1000);
}

export function immutableAssetKey(remote, method, body, headers) {
  if (method !== 'GET' || body != null || !/^https?:$/.test(remote.protocol)) return null;
  if (!/\/_app\/immutable\/.*\.(?:js|css)$/.test(remote.pathname) &&
      !/\/assets\/[^/]+[.-][a-zA-Z0-9_-]{8,}\.(?:js|css)$/.test(remote.pathname)) return null;
  const values = new Headers(headers);
  if (values.has('range') || values.has('authorization') || values.has('if-none-match') ||
      values.has('if-modified-since') || /no-cache|no-store/i.test(values.get('cache-control') || '')) return null;
  // Include destination cookies and all request headers; never reuse one
  // account's representation for a request with a different identity.
  return JSON.stringify([remote.href, [...values.entries()]]);
}

export class ImmutableAssets extends MetadataRequests {
  constructor() {
    super();
    this.contentTypePattern = /^(?:text\/(?:javascript|css)|application\/(?:javascript|x-javascript))(?:;|$)/i;
    this.completed = new Map();
    this.bytes = 0;
  }
  async request(key, load, signal) {
    if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
    const hit = this.completed.get(key);
    if (hit && hit.until > Date.now()) {
      this.completed.delete(key); this.completed.set(key, hit);
      return { ...hit.value.response, headers: { ...hit.value.response.headers }, body: hit.value.bytes.slice() };
    }
    if (hit) { this.completed.delete(key); this.bytes -= hit.value.bytes.byteLength; }
    // MetadataRequests owns cancellation-aware sharing and its 512 KiB
    // streaming cutoff. Oversized or failed assets are never retained.
    return super.request(key, load, signal);
  }
  canSnapshot(response, headers) { return lifetimeOf(headers) > 0; }
  async snapshot(load, signal, key) {
    let receivedAt;
    const value = await super.snapshot(async innerSignal => {
      const response = await load(innerSignal);
      receivedAt = Date.now();
      return response;
    }, signal);
    const until = receivedAt + lifetimeOf(new Headers(value.response.headers));
    if (value.bytes && until > Date.now()) {
      const old = this.completed.get(key);
      if (old) { this.completed.delete(key); this.bytes -= old.value.bytes.byteLength; }
      this.completed.set(key, { value, until });
      this.bytes += value.bytes.byteLength;
      while (this.completed.size > 16 || this.bytes > 4 * 1024 * 1024) {
        const oldest = this.completed.keys().next().value;
        this.bytes -= this.completed.get(oldest).value.bytes.byteLength;
        this.completed.delete(oldest);
      }
    }
    return value;
  }
}
