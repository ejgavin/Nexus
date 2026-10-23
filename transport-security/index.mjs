// Request confidentiality in addition to HTTPS. No server private key or shared
// secret is shipped to the browser. Responses retain their streaming format.
const encoder = new TextEncoder();
const keys = new Map();
const PREFIX = '/api/nexus-secure/';
const MAX_BYTES = 2 * 1024 * 1024;
const ALLOWED = /^\/api\/(?:bare|wsbridge|ssebridge|pollbridge|ssereplacement)\//;

function b64(bytes) {
  let value = '';
  for (let i = 0; i < bytes.length; i += 16384) value += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(value);
}
function unb64(value) { return Uint8Array.from(atob(value), c => c.charCodeAt(0)); }
function secureOrigin(url) {
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('Encrypted transport requires HTTPS (HTTP is allowed only on loopback for development)');
  }
}
function aborted(signal) {
  if (signal?.aborted) throw signal.reason || new DOMException('Request aborted', 'AbortError');
}
async function boundedBody(body, signal) {
  if (body == null) return new Uint8Array();
  const reader = new Response(body).body.getReader();
  const chunks = []; let length = 0;
  const cancel = () => { reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      aborted(signal);
      const { value, done } = await reader.read();
      aborted(signal);
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BYTES) { await reader.cancel(); throw new Error('Encrypted request body exceeds 2 MiB'); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
  } finally { signal?.removeEventListener('abort', cancel); reader.releaseLock(); }
}
async function waitForKey(promise, signal) {
  aborted(signal);
  if (!signal) return promise;
  let listener;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      listener = () => reject(signal.reason || new DOMException('Request aborted', 'AbortError'));
      signal.addEventListener('abort', listener, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', listener); }
}
async function publicKey(origin, fetchNative, previousKid) {
  // Concurrent stale-key replies should share one refresh, not delete the
  // newly pending/current key load for every failed resource on the page.
  if (previousKid && keys.get(origin)?.kid === previousKid) keys.delete(origin);
  const existing = keys.get(origin);
  if (existing && existing.expires > Date.now()) return existing.promise;
  const entry = { expires: Date.now() + 60000 };
  entry.promise = (async () => {
    const start = Date.now();
    const response = await fetchNative(origin + PREFIX + 'key', {
      // POST makes browsers supply Origin even for a same-origin deployment;
      // same-origin GETs can omit it and would fail the backend origin check.
      method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`Encrypted transport key unavailable (${response.status}); deploy the updated backend first`);
    const data = await response.json();
    if (data.v !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(data.kid) || typeof data.spki !== 'string' || !Number.isFinite(data.time)) {
      throw new Error('Invalid encrypted transport public key');
    }
    const key = await crypto.subtle.importKey('spki', unb64(data.spki), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
    if (key.algorithm.modulusLength < 3072) throw new Error('Encrypted transport rejected a weak public key');
    entry.kid = data.kid;
    return { key, kid: data.kid, offset: data.time - (start + Date.now()) / 2 };
  })().catch(error => { if (keys.get(origin) === entry) keys.delete(origin); throw error; });
  keys.set(origin, entry);
  return entry.promise;
}

export async function sealRequest(payload, keyInfo) {
  const keyBytes = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const nonce = b64(crypto.getRandomValues(new Uint8Array(16)));
  const plain = encoder.encode(JSON.stringify({ ...payload, v: 1, ts: Date.now() + keyInfo.offset, nonce }));
  if (plain.length > MAX_BYTES * 1.5 + 65536) throw new Error('Encrypted request is too large');
  // Padding reduces exact length disclosure; it does not conceal traffic timing.
  const padded = new Uint8Array(Math.ceil((plain.length + 4) / 1024) * 1024);
  new DataView(padded.buffer).setUint32(0, plain.length);
  padded.set(plain, 4);
  try {
    const aes = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
    const wrapped = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, keyInfo.key, keyBytes);
    const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(`nexus-request-v1:${keyInfo.kid}`), tagLength: 128 }, aes, padded);
    return { v: 1, kid: keyInfo.kid, key: b64(new Uint8Array(wrapped)), iv: b64(iv), data: b64(new Uint8Array(encrypted)) };
  } finally { keyBytes.fill(0); padded.fill(0); }
}

export function createEncryptedFetch(fetchNative, { enabled = typeof location !== 'undefined', clientOrigin = globalThis.location?.origin } = {}) {
  return async (input, init = {}) => {
    if (!enabled) return fetchNative(input, init); // Node consumers must explicitly opt in.
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!ALLOWED.test(url.pathname)) throw new Error('Encrypted transport refused an unsupported endpoint');
    secureOrigin(url);
    if (!globalThis.crypto?.subtle) throw new Error('Web Crypto is unavailable; encrypted transport will not send plaintext');
    const signal = init.signal || (input instanceof Request ? input.signal : undefined);
    aborted(signal);
    const method = String(init.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = Object.fromEntries(new Headers(init.headers || (input instanceof Request ? input.headers : {})));
    const body = init.body ?? (input instanceof Request ? input.body : null);
    const bytes = await boundedBody(body, signal);
    if (bytes.length && /^(?:GET|HEAD)$/.test(method)) throw new Error('GET/HEAD requests cannot have a body');
    if (typeof clientOrigin !== 'string') throw new Error('Encrypted transport requires the frontend origin');
    const payload = { method, path: url.pathname + url.search, headers, body: b64(bytes), origin: clientOrigin };
    let previousKid, refreshed = false, busyRetries = 0;
    for (let attempt = 0; attempt < 5; attempt++) {
      const info = await waitForKey(publicKey(url.origin, fetchNative, previousKid), signal);
      previousKid = info.kid;
      aborted(signal);
      const envelope = await sealRequest(payload, info);
      aborted(signal);
      const response = await fetchNative(url.origin + PREFIX + 'request', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(envelope),
        // The backend marks every envelope response no-store. Using default
        // here permits reuse of its 10-minute CORS preflight permission; POST
        // ciphertext and its response still must never enter the HTTP cache.
        signal, credentials: 'omit', cache: 'default', redirect: 'error', keepalive: init.keepalive === true,
      });
      if (response.headers.get('x-nexus-sealed') !== '1') throw new Error('Backend did not confirm encrypted request handling');
      const rejection = response.headers.get('x-nexus-sealed-error');
      if (rejection === 'busy' && (response.status === 429 || response.status === 503)) {
        previousKid = undefined; // Overload is not a stale key; reuse its cached public key.
        await response.body?.cancel();
        if (++busyRetries > 3) {
          const error = new Error('Encrypted transport is busy; retry shortly');
          error.code = 'NEXUS_TRANSPORT_BUSY'; throw error;
        }
        // Only an explicit pre-dispatch rejection is retryable, never a
        // destination's rate limit or an ambiguously interrupted upload.
        await new Promise((resolve, reject) => {
          const cancel = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); reject(signal.reason || new DOMException('Aborted', 'AbortError')); };
          const timer = setTimeout(() => { signal?.removeEventListener('abort', cancel); resolve(); }, 1000 + Math.random() * 250);
          signal?.addEventListener('abort', cancel, { once: true });
          if (signal?.aborted) cancel();
        });
        continue;
      }
      if (rejection === 'stale-key' && !refreshed) {
        refreshed = true;
        await response.body?.cancel();
        continue; // Safe: backend rejected this before forwarding anything.
      }
      return response;
    }
    throw new Error('Encrypted transport could not refresh the backend key');
  };
}
