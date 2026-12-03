// Hybrid transport:
//   normal mode:   Wisp -> standard Bare v3 -> HTTP bridge
//   bare-first:    standard Bare v3 -> HTTP bridge
//   WebSockets:     SSE/HTTP bridge (with optional direct long polling)
import BareTransport from '../baremod/index.mjs?build=nexus-v159';
import HttpBridgeTransport, { requestLooksLikeMedia, requestLooksLikeSse } from '../httpbridge/index.mjs?build=nexus-v159';
import { observeMediaStream } from './media-stream.mjs?build=nexus-v159';
import { createUmpObserver } from './youtube-ump.mjs?build=nexus-v159';
import { MetadataRequests, metadataKey } from './metadata-requests.mjs?build=nexus-v159';
import { ScriptCache, scriptCacheKey } from './script-cache.mjs?build=nexus-v159';
import { MediaScheduler, isMediaSegment, releaseWithBody } from './media-scheduler.mjs?build=nexus-v159';
import { withNexusProxyUserAgent } from '../proxy-user-agent.mjs?build=nexus-v159';

let hybridRequestSequence = 0;
let hybridSocketSequence = 0;

function endpoint(value) {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch (_) {
    return String(value || '').slice(0, 240);
  }
}

function alignKrillionRequestHeaders(remote, method, headers) {
  const host = String(remote?.hostname || '').toLowerCase();
  const cookieDomain = host === 'krillionfree.com' || host.endsWith('.krillionfree.com')
    ? 'krillionfree.com'
    : host === 'krillion.io' || host.endsWith('.krillion.io') ? 'krillion.io' : '';
  if (!cookieDomain) return headers;
  const aligned = { ...headers };
  const cookies = [];
  for (const name of Object.keys(aligned)) {
    if (/^cookie$/i.test(name)) {
      cookies.push(...String(aligned[name] || '').split(';').map(value => value.trim()).filter(Boolean));
      delete aligned[name];
    }
  }
  const preservedCookies = cookies.filter(value => !/^krillion-low-power\s*=/i.test(value));
  preservedCookies.push('krillion-low-power=1');
  aligned.Cookie = preservedCookies.join('; ');
  // Same-origin answer submissions must carry Krillion's site identity rather
  // than Nexus's hosting origin.
  if (String(method || '').toUpperCase() === 'POST' &&
      (/^\/api\/(?:submit|game\/(?:start|visit))$/.test(remote.pathname))) {
    for (const name of Object.keys(aligned)) {
      if (/^(?:origin|referer)$/i.test(name)) delete aligned[name];
    }
    aligned.origin = `https://${cookieDomain}`;
    aligned.referer = `https://${cookieDomain}/`;
  }
  return aligned;
}

function alignMotifChatRequestHeaders(remote, method, headers) {
  // Motif's Next.js chat action posts back to /chat and validates the Origin
  // against the host serving the action. Inside Nexus the browser sees the
  // proxy origin, so forward the target site's same-origin context instead.
  // Keep this narrowly scoped: other Motif endpoints and all other sites keep
  // their original request headers.
  if (String(remote?.hostname || '').toLowerCase() !== 'chat.motiftech.io' ||
      String(method || '').toUpperCase() !== 'POST' || remote.pathname !== '/chat') return headers;

  const existingReferer = headerValue(headers, 'referer');
  let referer = new URL('/chat', remote.origin).href;
  try {
    const parsedReferer = new URL(existingReferer);
    // Preserve the actual first-party page URL, including query state such as
    // a conversation ID. Only replace a proxy-origin or unusable referrer.
    if (parsedReferer.origin === remote.origin) referer = parsedReferer.href;
  } catch (_) {}

  const aligned = {};
  for (const [name, value] of Object.entries(headers || {})) {
    if (!/^(?:origin|referer)$/i.test(name)) aligned[name] = value;
  }
  aligned.Origin = remote.origin;
  aligned.Referer = referer;
  return aligned;
}

function isMotifChatAction(remote, method) {
  return String(remote?.hostname || '').toLowerCase() === 'chat.motiftech.io' &&
    String(method || '').toUpperCase() === 'POST' && remote.pathname === '/chat';
}

function shouldUseMotifChatBridge(remote, method, headers) {
  // Next.js Server Actions carry their opaque action ID in this header. Send
  // these state-changing requests through the fetch-based bridge on the first
  // attempt: it forwards the body as bytes and avoids a second submission if
  // a Bare response is ambiguous.
  return isMotifChatAction(remote, method) && !!headerValue(headers, 'next-action');
}

function requestBodyByteLength(body) {
  if (body == null) return 0;
  if (typeof body === 'string') return new TextEncoder().encode(body).byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (typeof Blob !== 'undefined' && body instanceof Blob) return body.size;
  return null;
}

function reportMotifChatResponse(remote, method, response, requestId, transport) {
  if (!isMotifChatAction(remote, method) || Number(response?.status || 0) < 400) return;
  const headers = new Headers(response.headers || {});
  emitHybridDiagnostic('motif.chat.upstream-error', {
    requestId,
    transport,
    status: response.status,
    statusText: response.statusText || '',
    contentType: headers.get('content-type'),
    contentLength: headers.get('content-length'),
    server: headers.get('server'),
    requestIdHeader: headers.get('x-request-id') || headers.get('x-vercel-id') || headers.get('cf-ray'),
  }, 'error');
}

function errorDetails(error) {
  return { name: error?.name || 'Error', message: error?.message || String(error) };
}

function responsePreview(response) {
  const body = response?.body;
  if (!body) return '';
  try {
    const bytes = body instanceof Uint8Array
      ? body
      : body instanceof ArrayBuffer
        ? new Uint8Array(body)
        : ArrayBuffer.isView(body)
          ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
          : null;
    return bytes ? new TextDecoder().decode(bytes.subarray(0, 512)) : '';
  } catch (_) {
    return '';
  }
}

function headerValue(headers, name) {
  const wanted = String(name || '').toLowerCase();
  const key = Object.keys(headers || {}).find((entry) => entry.toLowerCase() === wanted);
  return key ? String(headers[key] || '') : '';
}

function looksLikeTransportFailure(response, method) {
  const status = Number(response?.status || 0);
  // Epoxy/Wisp can surface a network failure as a response-shaped object with
  // status 0. Passing that through makes Scramjet construct an invalid native
  // Response and produces a misleading status-range exception.
  if (status < 200 || status > 599) return true;
  // GET/HEAD/OPTIONS are safe to replay. A transport proxy can turn an
  // otherwise healthy asset into a generic 500, so do not require a specific
  // error-body string before trying the alternate path. If the alternate
  // path returns the same real upstream 500, that response is still returned.
  return status >= 500 && status <= 599 && /^(GET|HEAD|OPTIONS)$/i.test(String(method || 'GET'));
}

function looksLikeBareFailure(response, method) {
  const status = Number(response?.status || 0);
  if (status < 200 || status > 599) return true;
  // Bare's own rate-limit errors throw from bare.request(). A returned 429 is
  // the upstream site's response and may establish challenge cookies. Replay
  // through another transport would unnecessarily repeat verification traffic.
  return status >= 500 && /^(GET|HEAD|OPTIONS)$/i.test(String(method || 'GET'));
}

async function makeReplayableBody(body) {
  if (body == null) return body;
  if (body instanceof ArrayBuffer) return body.slice(0);
  if (ArrayBuffer.isView(body)) {
    return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
  }
  if (body instanceof Blob) return body.arrayBuffer();
  if (typeof body.getReader === 'function') {
    return new Response(body).arrayBuffer();
  }
  return body;
}

let nexusHybridDiagnosticChannel;
function emitHybridDiagnostic(message, details, level = 'info') {
  try {
    nexusHybridDiagnosticChannel ||= new BroadcastChannel('nexus-diagnostics');
    nexusHybridDiagnosticChannel.postMessage({
      type: 'nexus-transport-diagnostic', source: 'Hybrid transport', event: message,
      details: details || {}, level, at: Date.now(),
    });
  } catch (_) {}
}

function hybridLog(message, details) {
  emitHybridDiagnostic(message, details, 'info');
  try { if (globalThis.localStorage?.getItem('nexus-scramjet-logs') !== '1') return; } catch (_) { return; }
  console.log('%c[Nexus:hybrid]', 'color:#34d399;font-weight:700', new Date().toISOString(), message, details || '');
}

function hybridWarn(message, details) {
  emitHybridDiagnostic(message, details, 'error');
  try { if (globalThis.localStorage?.getItem('nexus-scramjet-logs') !== '1') return; } catch (_) { return; }
  console.warn('%c[Nexus:hybrid]', 'color:#f97316;font-weight:700', new Date().toISOString(), message, details || '');
}

export default class HybridTransport {
  constructor(wispurl, bareurl, bridgeurl, ssebridgeurl, pollbridgeurl, mode, websocketMode, sseReplacementUrl) {
    // Keep old five-argument deployments loadable while the parent/embedded
    // pages roll out the new polling endpoint argument.
    if (mode === undefined && (pollbridgeurl === 'bare-first' || pollbridgeurl === 'wisp-first')) {
      mode = pollbridgeurl;
      pollbridgeurl = '';
    }
    this.bareFirst = String(mode || '').toLowerCase() === 'bare-first';
    this.pollOnly = String(websocketMode || '').toLowerCase() === 'poll-only';
    this.sseReplacement = !!String(sseReplacementUrl || '');
    // Wisp includes a large WASM/runtime bundle. Bare-first never uses it;
    // don't download or parse it on the default page-loading critical path.
    this.wispUrl = String(wispurl || '');
    this.wisp = null;
    this.bare = new BareTransport(String(bareurl || ''));
    this.bridge = new HttpBridgeTransport({
      base: String(bridgeurl || ''),
      websocketBase: String(ssebridgeurl || bridgeurl || ''),
      pollBase: String(pollbridgeurl || ''),
      sseReplacementBase: String(sseReplacementUrl || ''),
      sseReplacement: this.sseReplacement,
      websocketMode: websocketMode === 'heartbeat' ? 'heartbeat' : (this.pollOnly ? 'poll-only' : 'auto'),
    });
    this.websocket = this.bridge;
    this.websocketKind = 'HTTP bridge';
    this.ready = false;
    this.wispUnavailable = this.bareFirst;
    this.bareUnavailable = false;
    this.bareRetryAt = 0;
    this.bareOriginRetryAt = new Map();
    this.destinationDnsFailures = new Map();
    this.metadataRequests = new MetadataRequests();
    this.scriptCache = new ScriptCache();
    this.mediaScheduler = new MediaScheduler();
    this.activePageTransport = null;
    // This fallback buffers ordinary replies, including JavaScript modules.
    // Five seconds can expire during an upstream cold start or asset burst,
    // turning otherwise valid imports into permanent page-load failures.
    this.bridgeTimeoutMs = 30000;
    // The JSON fallback buffers the complete file before returning. Its
    // deadline must not be the short page/API setup timeout.
    this.mediaBridgeTimeoutMs = 60000;
    hybridLog('constructed', {
      mode: this.bareFirst ? 'bare-first' : 'wisp-first',
      pageFallbackOrder: this.bareFirst ? ['Bare HTTP', 'HTTP bridge'] : ['Wisp', 'Bare HTTP', 'HTTP bridge'],
      websocketTransport: this.pollOnly ? 'HTTP long polling (direct)' : (pollbridgeurl ? 'SSE → HTTP long-poll fallback' : (ssebridgeurl ? 'SSE WebSocket bridge' : 'HTTP bridge event stream')),
      wisp: this.bareFirst ? 'disabled' : endpoint(wispurl),
      bare: endpoint(bareurl),
      bridge: endpoint(bridgeurl),
      sseBridge: endpoint(ssebridgeurl || bridgeurl),
      pollBridge: endpoint(pollbridgeurl),
      sseReplacement: this.sseReplacement ? endpoint(sseReplacementUrl) : 'disabled',
    });
  }

  init() {
    if (this.ready) return Promise.resolve();
    if (!this.initPromise) this.initPromise = this.initialize().finally(() => { this.initPromise = null; });
    return this.initPromise;
  }

  async initWisp() {
    if (this.bareFirst) return;
    if (!this.wisp) {
      const { default: WispTransport } = await import('../e7px/index.mjs');
      this.wisp = new WispTransport({ wisp: this.wispUrl });
    }
    return this.wisp.init();
  }

  async initialize() {
    hybridLog('init.start', {
      pages: this.bareFirst ? 'Bare HTTP -> HTTP bridge' : 'Wisp -> Bare HTTP -> HTTP bridge',
      websocket: this.pollOnly ? 'HTTP long polling (direct)' : (this.bridge.pollBase ? 'SSE → HTTP long-poll fallback' : (this.bridge.websocketBase !== this.bridge.base ? 'SSE WebSocket bridge' : 'HTTP bridge event stream')),
    });
    const results = await Promise.allSettled([
      this.bareFirst ? Promise.resolve('skipped') : this.initWisp(),
      this.bare.init(),
      this.bridge.init(),
    ]);
    if (!this.bareFirst && results[0].status === 'rejected') {
      this.wispUnavailable = true;
      hybridWarn('init.wisp.failed; Bare HTTP will be tried first', errorDetails(results[0].reason));
    } else if (!this.bareFirst) {
      hybridLog('init.wisp.ready', { endpoint: endpoint(this.wisp.wisp) });
    }
    if (results[1].status === 'rejected') {
      this.bareUnavailable = true;
      hybridWarn('init.bare.failed; HTTP bridge remains available', errorDetails(results[1].reason));
    } else {
      hybridLog('init.bare.ready', { endpoint: endpoint(this.bare.http || this.bare.base) });
    }
    if (results[2].status === 'rejected') {
      hybridWarn('init.httpbridge.failed', errorDetails(results[2].reason));
    } else {
      hybridLog('init.httpbridge.ready', { endpoint: endpoint(this.bridge.base) });
    }
    if (this.bareUnavailable && results[2].status === 'rejected') {
      throw new Error(this.bareFirst
        ? 'Bare HTTP and the HTTP bridge both failed to initialize'
        : 'Wisp, Bare HTTP, and the HTTP bridge all failed to initialize');
    }
    this.ready = true;
    hybridLog('init.complete', {
      ready: this.ready,
      wispAvailable: !this.bareFirst && !this.wispUnavailable,
      bareAvailable: !this.bareUnavailable,
      bridgeAvailable: results[2].status === 'fulfilled',
    });
  }

  async meta() {
    hybridLog('meta.start');
    if (!this.bareFirst && !this.wispUnavailable && this.wisp?.meta) await this.wisp.meta();
    if (!this.bareUnavailable && this.bare.meta) await this.bare.meta();
    hybridLog('meta.complete');
  }

  markPageTransport(selected, details = {}) {
    if (this.activePageTransport === selected) return;
    const previous = this.activePageTransport;
    this.activePageTransport = selected;
    hybridLog('transport.changed', {
      from: previous || 'none',
      to: selected,
      ...details,
    });
  }

  async request(remote, method, body, headers, signal, unshared = false, scheduled = false) {
    const assetKey = !unshared && scriptCacheKey(remote, method, body, headers);
    if (assetKey) {
      if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
      const cached = this.scriptCache.get(assetKey);
      if (cached) {
        hybridLog('request.script.cache-hit', { url: endpoint(remote.href) });
        return cached;
      }
      const response = await this.request(remote, method, body, headers, signal, true, scheduled);
      return this.scriptCache.capture(assetKey, response);
    }
    if (!scheduled && body == null && isMediaSegment(remote, method)) {
      const queuedAt = Date.now();
      const release = await this.mediaScheduler.acquire(remote.origin, signal);
      try {
        if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
        const response = await this.request(remote, method, body, headers, signal, unshared, true);
        if (response.status === 429) {
          const retryAfterMs = this.mediaScheduler.rateLimited(remote.origin, response.headers);
          emitHybridDiagnostic('media.rate-limited', {
            url: endpoint(remote.href), status: 429, retryAfterMs,
            message: 'Upstream media server rate limited this request; no transport replay',
          }, 'warn');
          // Error bodies must not hold a segment slot while the player retries.
          release();
          return response;
        }
        const queuedMs = Date.now() - queuedAt;
        hybridLog('media.segment.response', { url: endpoint(remote.href), status: response.status, queuedAndHeadersMs: queuedMs });
        return releaseWithBody(response, release, signal);
      } catch (error) { release(); throw error; }
    }
    const key = !unshared && metadataKey(remote, method, body, headers);
    if (key) {
      if (this.metadataRequests.pending.has(key)) hybridLog('request.metadata.shared', { url: endpoint(remote.href) });
      return this.metadataRequests.request(key,
        sharedSignal => this.request(remote, method, body, headers, sharedSignal, true), signal);
    }
    const startedAt = Date.now();
    const requestId = `http-${++hybridRequestSequence}`;
    hybridLog('request.start', { requestId, method, url: endpoint(remote.href) });
    const requestBody = await makeReplayableBody(body);
    // Bare-Mux normally supplies a plain object, but Scramjet integrations can
    // pass a Headers instance. Normalize once so Bare can JSON-encode the
    // destination headers and every fallback receives the same set.
    const requestHeaders = alignMotifChatRequestHeaders(remote, method,
      alignKrillionRequestHeaders(remote, method, withNexusProxyUserAgent(headers)));
    if (isMotifChatAction(remote, method)) {
      const contextHeaders = new Headers(requestHeaders);
      emitHybridDiagnostic('motif.chat.request-context', {
        requestId,
        bodyBytes: requestBodyByteLength(requestBody),
        originMatchesTarget: contextHeaders.get('origin') === remote.origin,
        refererMatchesTarget: (() => { try { return new URL(contextHeaders.get('referer')).origin === remote.origin; } catch (_) { return false; } })(),
        hasNextAction: contextHeaders.has('next-action'),
        contentType: contextHeaders.get('content-type'),
        hasCookieHeader: contextHeaders.has('cookie'),
      }, 'info');
    }
    const mediaRequest = requestLooksLikeMedia(remote, requestHeaders, method);
    const verificationRequest = remote.hostname === 'jnn-pa.googleapis.com' ||
      remote.hostname === 'deviceintegritytokens-pa.googleapis.com' ||
      ((remote.hostname === 'youtube.com' || remote.hostname.endsWith('.youtube.com')) &&
        /^\/youtubei\/v1\/att\/(?:get|log)$/.test(remote.pathname)) ||
      (remote.hostname === 'www.google.com' && remote.pathname.startsWith('/js/bg/'));
    if (verificationRequest) emitHybridDiagnostic('youtube.verification.request', {
      requestId, host: remote.hostname, method,
      // Do not log challenge URLs, body bytes, cookies or token values.
      youtubeOrigin: new Headers(requestHeaders).get('origin') === 'https://www.youtube.com',
    }, 'info');
    const observeMedia = (response, transport) => {
      if (verificationRequest) emitHybridDiagnostic('youtube.verification.response', {
        requestId, host: remote.hostname, status: response.status, transport,
        latencyMs: Date.now() - startedAt,
      }, response.status >= 400 ? 'error' : 'info');
      if (!mediaRequest) return response;
      let inspector;
      try {
        const metadata = new Headers(response.headers);
        if (/POST/i.test(method) && /(^|\.)googlevideo\.com$/i.test(remote.hostname) && remote.pathname === '/videoplayback' && /(?:yt-ump|octet-stream)/i.test(metadata.get('content-type') || '')) {
          inspector = createUmpObserver((event, details) => emitHybridDiagnostic('youtube.ump.' + event,
            { requestId, transport, ...details }, event === 'server-error' ? 'error' : 'info'));
        }
        hybridLog('media.headers', {
          requestId, url: endpoint(remote.href), transport, status: response.status,
          headersMs: Date.now() - startedAt, range: new Headers(requestHeaders).get('range'),
          contentType: metadata.get('content-type'), contentLength: metadata.get('content-length'),
          contentRange: metadata.get('content-range'), acceptRanges: metadata.get('accept-ranges'),
        });
      } catch (_) { /* Diagnostic metadata must not break playback. */ }
      return observeMediaStream(response, (event, details) => {
        emitHybridDiagnostic('media.body.' + event, { requestId, transport, ...details }, event === 'failed' ? 'error' : 'info');
      }, startedAt, inspector);
    };

    const bridgeRequest = async (reason, useSseReplacement = false) => {
      const controller = new AbortController();
      const abortBridge = () => controller.abort();
      let timeoutId;
      if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener('abort', abortBridge, { once: true });
      }
      const timeoutMs = mediaRequest ? this.mediaBridgeTimeoutMs : this.bridgeTimeoutMs;
      timeoutId = setTimeout(() => controller.abort(new DOMException(`HTTP bridge timed out after ${timeoutMs}ms`, 'TimeoutError')), timeoutMs);
      try {
        hybridLog('request.httpbridge.start', { requestId, reason, url: endpoint(remote.href), sseReplacement: useSseReplacement, mediaRequest, timeoutMs });
        const response = await this.bridge.request(remote, method, requestBody, requestHeaders, controller.signal, { sseReplacement: useSseReplacement });
        // An SSE replacement returns a stream whose lifetime is the upstream
        // request, not the short bridge-open timeout used for normal replies.
        // Leave the caller's abort signal connected, but stop the setup timer
        // once the replacement stream has been handed to Scramjet.
        if (useSseReplacement && response?.body instanceof ReadableStream) clearTimeout(timeoutId);
        hybridLog('request.httpbridge.complete', { requestId, status: response.status });
        reportMotifChatResponse(remote, method, response, requestId, 'HTTP bridge');
        this.markPageTransport('HTTP bridge', { requestId, status: response.status, reason });
        return observeMedia(response, 'HTTP bridge');
      } finally {
        clearTimeout(timeoutId);
        if (signal) signal.removeEventListener('abort', abortBridge);
      }
    };

    const bridgeFallback = async (reason) => {
      try {
        return await bridgeRequest(reason);
      } catch (error) {
        hybridWarn('request.httpbridge.failed', { requestId, error: errorDetails(error) });
        throw error;
      }
    };

    const bareRequest = async (reason) => {
      const dnsFailure = this.destinationDnsFailures.get(remote.hostname);
      if (dnsFailure && dnsFailure.until > Date.now()) {
        if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
        hybridLog('request.bare.destination-cooldown', { requestId, url: endpoint(remote.href) });
        throw new Error(dnsFailure.message);
      }
      this.destinationDnsFailures.delete(remote.hostname);
      // A browser CORS/preflight race or a single upstream failure must not
      // permanently poison Bare for the whole tab. Keep the bridge fallback
      // fast during a short cooldown, then probe Bare again automatically.
      // A failed metadata/API request should not force audio and video through
      // the buffering JSON bridge for the remainder of Bare's cooldown.
      const originCooldown = this.bareOriginRetryAt.get(remote.origin) || 0;
      const startupAsset = /\.(?:m?js|css|wasm)$/i.test(remote.pathname) && method === 'GET';
      if (((this.bareUnavailable && Date.now() < this.bareRetryAt) || Date.now() < originCooldown) && !mediaRequest && !startupAsset) {
        return bridgeFallback('Bare HTTP retry cooldown after ' + reason);
      }
      this.bareUnavailable = false;
      let response;
      try {
        hybridLog('request.bare.start', { requestId, reason, url: endpoint(remote.href) });
        response = await this.bare.request(remote, method, requestBody, requestHeaders, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        // Both transports use the same encrypted gateway. Replaying into the
        // bridge after its explicit overload rejection only doubles pressure.
        if (error?.code === 'NEXUS_TRANSPORT_BUSY') throw error;
        // A destination DNS failure is not a Bare outage. Both transports
        // resolve it on the same backend, so replay only adds latency.
        if (/host could not be resolved|ENOTFOUND|EAI_AGAIN/i.test(error?.message || '')) {
          // A short, bounded negative cache avoids repeating the same dead
          // provider lookup for every result. Temporary resolver errors are
          // not cached; retry after five seconds rather than disabling Bare.
          if (!/EAI_AGAIN/i.test(error?.message || '')) {
            if (this.destinationDnsFailures.size >= 64) this.destinationDnsFailures.delete(this.destinationDnsFailures.keys().next().value);
            this.destinationDnsFailures.set(remote.hostname, { until: Date.now() + 5000, message: error.message });
          }
          hybridWarn('request.bare.destination-failed; not replaying DNS failure', { requestId, url: endpoint(remote.href), error: errorDetails(error) });
          throw error;
        }
        // Do not redirect every other site's assets after one failed request.
        // Bound the per-origin cooldown state for long-lived browsing sessions.
        if (this.bareOriginRetryAt.size >= 64) this.bareOriginRetryAt.delete(this.bareOriginRetryAt.keys().next().value);
        this.bareOriginRetryAt.set(remote.origin, Date.now() + 5000);
        hybridWarn('request.bare.failed; using HTTP bridge fallback', { requestId, error: errorDetails(error) });
        return bridgeFallback('Bare HTTP request failed');
      }
      if (looksLikeBareFailure(response, method)) {
        hybridWarn('request.bare returned transport-like failure; trying HTTP bridge', {
          requestId,
          status: response.status,
          preview: responsePreview(response).slice(0, 160),
        });
        // This fallback is outside the Bare try/catch. If the bridge fails,
        // do not mislabel Bare as unavailable or retry the same bridge twice.
        // Release the failed response before opening the alternate transfer.
        // Otherwise an unread error stream can occupy an upstream connection.
        if (response.body?.cancel) response.body.cancel().catch(() => {});
        return bridgeFallback('Bare HTTP returned ' + response.status);
      }
      hybridLog('request.bare.complete', { requestId, status: response.status });
      reportMotifChatResponse(remote, method, response, requestId, 'Bare HTTP');
      this.bareOriginRetryAt.delete(remote.origin);
      this.markPageTransport('Bare HTTP', { requestId, status: response.status, reason });
      return observeMedia(response, 'Bare HTTP');
    };

    const useSseReplacementForRequest = this.sseReplacement && requestLooksLikeSse(remote, requestHeaders);
    if (useSseReplacementForRequest) {
      try {
        return await bridgeRequest('SSE response selected; delivering through HTTP polling', true);
      } catch (error) {
        hybridWarn('request.sse-replacement.failed; using normal page fallback', { requestId, error: errorDetails(error) });
        // Keep the opt-in feature non-fatal if the replacement endpoint is
        // unavailable; ordinary Bare/bridge loading remains available.
      }
    }

    if (shouldUseMotifChatBridge(remote, method, requestHeaders)) {
      emitHybridDiagnostic('motif.chat.transport-selection', {
        requestId,
        transport: 'HTTP bridge',
        reason: 'Next.js Server Action; use byte-preserving fetch forwarding without replay',
      }, 'info');
      return bridgeFallback('Motif Next.js Server Action uses HTTP bridge');
    }

    if (this.bareFirst) return bareRequest('Bare-first mode; Wisp disabled');
    if (this.wispUnavailable) return bareRequest('Wisp previously failed');

    try {
      const response = await this.wisp.request(remote, method, requestBody, requestHeaders, signal);
      if (looksLikeTransportFailure(response, method)) {
        this.wispUnavailable = true;
        hybridWarn('request.wisp returned transport-like failure; switching session to Bare HTTP', {
          requestId,
          status: response.status,
          preview: responsePreview(response).slice(0, 160),
        });
        return bareRequest('Wisp returned ' + response.status);
      }
      hybridLog('request.wisp.complete', { requestId, status: response.status });
      this.markPageTransport('Wisp', { requestId, status: response.status });
      return observeMedia(response, 'Wisp');
    } catch (error) {
      this.wispUnavailable = true;
      hybridWarn('request.wisp.failed; trying Bare HTTP', { requestId, error: errorDetails(error) });
      return bareRequest('Wisp request failed');
    }
  }

  connect(url, protocols, requestHeaders, onopen, onmessage, onclose, onerror) {
    requestHeaders = withNexusProxyUserAgent(requestHeaders);
    const socketId = `hybrid-ws-${++hybridSocketSequence}`;
    const websocketTransport = this.bridge.heartbeatStream ? 'Heartbeat binary stream → HTTP polling' : (this.pollOnly ? 'HTTP long polling' : (this.bridge.pollBase ? 'SSE → HTTP polling fallback' : (this.bridge.websocketBase !== this.bridge.base ? 'SSE bridge' : 'HTTP bridge')));
    hybridLog('websocket.route', {
      socketId,
      selected: websocketTransport,
      websocketMode: websocketTransport,
      implementation: this.websocketKind,
      browserWebSocketOpened: false,
      url: endpoint(url.href),
      protocols: protocols || [],
    });
    try {
      const handlers = this.websocket.connect(
        url,
        protocols,
        requestHeaders,
        (protocol) => { hybridLog('websocket.upstream.open', { socketId, protocol: protocol || '' }); onopen(protocol); },
        (data) => { hybridLog('websocket.upstream.message', { socketId, bytes: data?.byteLength ?? data?.length ?? 0, type: typeof data }); onmessage(data); },
        (code, reason) => { hybridWarn('websocket.upstream.close', { socketId, code, reason: reason || '' }); onclose(code, reason); },
        (error) => { hybridWarn('websocket.upstream.error', { socketId, error: errorDetails(error) }); onerror(error); },
      );
      hybridLog('websocket.route.ready', { socketId, handlers: Array.isArray(handlers) ? handlers.length : typeof handlers });
      return handlers;
    } catch (error) {
      hybridWarn('websocket.route.failed', { socketId, error: errorDetails(error) });
      throw error;
    }
  }
}
