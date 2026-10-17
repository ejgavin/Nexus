// HTTP replacement for the WebSocket-facing transport.
// The backend keeps the real upstream WebSocket open. This client uses:
//   GET  /events/:id  (SSE-like streamed response, downstream)
//   GET  /poll/:id    (bounded JSON long-poll downstream)
//   POST /send/:id    (upstream data)
// It implements the same transport shape as e7px/l9cx for bare-mux.
import BareTransport from '../baremod/index.mjs?build=nexus-v125';
import { createEncryptedFetch } from '../transport-security/index.mjs?build=nexus-v125';
import { withNexusProxyUserAgent } from '../proxy-user-agent.mjs?build=nexus-v125';
const fetch = createEncryptedFetch((...args) => globalThis.fetch(...args));

function toBase64(bytes) {
  let text = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    text += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(text);
}

function fromBase64(value) {
  const text = atob(value);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

export function bridgeResponseStatus(value) {
  const status = typeof value === 'number' || (typeof value === 'string' && value.trim())
    ? Number(value) : NaN;
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new Error(`HTTP bridge returned an invalid upstream status (${String(value)}); expected 200–599`);
  }
  return status;
}

const STREAM_FRAME_MAGIC = [0x4e, 0x58, 0x53, 0x54]; // "NXST"
const STREAM_METADATA_LIMIT = 256 * 1024;

function joinByteChunks(chunks, length) {
  const joined = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

function bridgeBodyStream(reader, initialBytes) {
  let finished = false;
  return new ReadableStream({
    start(controller) {
      if (initialBytes?.byteLength) controller.enqueue(initialBytes);
    },
    async pull(controller) {
      if (finished) return;
      try {
        const result = await reader.read();
        if (result.done) {
          finished = true;
          try { reader.releaseLock(); } catch (_) {}
          controller.close();
          return;
        }
        if (result.value?.byteLength) controller.enqueue(result.value);
      } catch (error) {
        finished = true;
        try { reader.releaseLock(); } catch (_) {}
        controller.error(error);
      }
    },
    cancel(reason) {
      finished = true;
      return reader.cancel(reason).finally(() => {
        try { reader.releaseLock(); } catch (_) {}
      });
    },
  }, { highWaterMark: 0 });
}

// The bridge wraps upstream metadata in an 8-byte length-prefixed preamble,
// then leaves the body as raw bytes. Parse only the small preamble here and
// hand the still-live reader back as a stream; never wait for upstream EOF.
export async function readBridgeStreamResponse(response, method = 'GET', hasRange = false) {
  const reader = response?.body?.getReader?.();
  if (!reader) throw new Error('HTTP bridge stream returned no response body');
  const chunks = [];
  let received = 0;
  const ensureBytes = async (minimum) => {
    while (received < minimum) {
      const next = await reader.read();
      if (next.done) throw new Error('HTTP bridge stream ended before its metadata frame was complete');
      if (!next.value?.byteLength) continue;
      chunks.push(next.value);
      received += next.value.byteLength;
    }
  };

  try {
    await ensureBytes(8);
    let prefix = joinByteChunks(chunks, received);
    if (STREAM_FRAME_MAGIC.some((byte, index) => prefix[index] !== byte)) {
      throw new Error('HTTP bridge stream has an invalid frame signature');
    }
    const metadataLength = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength).getUint32(4);
    if (!metadataLength || metadataLength > STREAM_METADATA_LIMIT) {
      throw new Error(`HTTP bridge stream metadata length is invalid (${metadataLength})`);
    }
    const frameLength = 8 + metadataLength;
    await ensureBytes(frameLength);
    prefix = joinByteChunks(chunks, received);

    let metadata;
    try {
      metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(prefix.subarray(8, frameLength)));
    } catch (_) {
      throw new Error('HTTP bridge stream metadata is invalid JSON');
    }
    if (metadata?.v !== 1 || !metadata.headers || typeof metadata.headers !== 'object' || Array.isArray(metadata.headers)) {
      throw new Error('HTTP bridge stream metadata has an invalid shape');
    }

    const status = bridgeResponseStatus(metadata.status);
    const headers = { ...metadata.headers };
    const key = (name) => Object.keys(headers).find((header) => header.toLowerCase() === name);
    const encodingKey = key('content-encoding');
    const encoded = encodingKey && !/^identity$/i.test(String(headers[encodingKey] || ''));
    if (encoded) {
      // Fetch may transparently decompress upstream responses. Do not carry
      // stale representation metadata into the proxied response.
      delete headers[encodingKey];
      const lengthKey = key('content-length');
      const etagKey = key('etag');
      if (lengthKey) delete headers[lengthKey];
      if (etagKey) delete headers[etagKey];
    }
    if (hasRange) headers[key('cache-control') || 'cache-control'] = 'no-store';

    const initialBody = prefix.subarray(frameLength);
    const noBody = String(method).toUpperCase() === 'HEAD' || [204, 205, 304].includes(status);
    const body = noBody ? null : bridgeBodyStream(reader, initialBody);
    if (noBody) {
      try { await reader.cancel(); } catch (_) {}
      try { reader.releaseLock(); } catch (_) {}
    }
    const checked = new Response(body, { status, statusText: metadata.statusText || '', headers });
    return {
      body: checked.body,
      headers,
      status: checked.status,
      statusText: checked.statusText,
      initialBodyBytes: noBody ? 0 : initialBody.byteLength,
    };
  } catch (error) {
    try { await reader.cancel(error); } catch (_) {}
    try { reader.releaseLock(); } catch (_) {}
    throw error;
  }
}

async function toBytes(value) {
  if (value == null) return new Uint8Array();
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new Uint8Array(await new Response(value).arrayBuffer());
}

function headerObject(headers) {
  return headers instanceof Headers ? Object.fromEntries(headers.entries()) : { ...(headers || {}) };
}

function headerValue(headers, name) {
  const wanted = String(name || '').toLowerCase();
  const key = Object.keys(headers || {}).find((entry) => entry.toLowerCase() === wanted);
  return key ? String(headers[key] || '') : '';
}

export function requestLooksLikeSse(remote, headers) {
  if (/text\/event-stream/i.test(headerValue(headers, 'accept'))) return true;
  // A path such as /images/media/event/thumb/photo.jpg is a static asset,
  // not an EventSource. Its previous SSE probe delayed and sometimes aborted
  // real images before Bare got a chance to serve them.
  if (requestLooksLikeMedia(remote, headers)) return false;
  try {
    const url = remote instanceof URL ? remote : new URL(String(remote || ''));
    const pathAndQuery = `${url.pathname}${url.search}`;
    return /(?:^|[\/_-])(?:sse|events?|event-stream|subscribe|subscriptions)(?:[\/_?&=-]|$)/i.test(pathAndQuery);
  } catch (_) {
    return false;
  }
}

export function requestLooksLikeMedia(remote, headers, method = 'GET') {
  const requestHeaders = headerObject(headers);
  const normalizedMethod = String(method || 'GET').toUpperCase();
  // YouTube's SABR media is a binary POST, not a GET with a Range header.
  // Include it in media timeouts and body diagnostics without changing it.
  try {
    const url = remote instanceof URL ? remote : new URL(String(remote || ''));
    if (normalizedMethod === 'POST' && /(^|\.)googlevideo\.com$/i.test(url.hostname) && url.pathname === '/videoplayback') return true;
  } catch (_) {}
  if (normalizedMethod !== 'GET' && normalizedMethod !== 'HEAD') return false;
  if (Object.keys(requestHeaders).some((name) => name.toLowerCase() === 'range')) return true;
  try {
    const assetUrl = remote instanceof URL ? remote : new URL(String(remote || ''));
    if (/\.(?:[cm]?js|css|json|map)$/i.test(assetUrl.pathname)) return false;
  } catch (_) {}
  if (/(?:video|audio|image|font)\//i.test(headerValue(requestHeaders, 'accept'))) return true;
  if (/(?:application\/vnd\.apple\.mpegurl|application\/x-mpegurl|application\/dash\+xml|application\/ogg|application\/octet-stream|application\/wasm)/i.test(headerValue(requestHeaders, 'accept'))) return true;
  try {
    const url = remote instanceof URL ? remote : new URL(String(remote || ''));
    const value = `${url.pathname}${url.search}`;
    let decoded = value;
    try { decoded = decodeURIComponent(value); } catch (_) {}
    return /\.(?:m3u8|m3u|mpd|mp4|m4v|webm|m4s|ts|mts|m2ts|mov|avi|flv|mkv|wmv|asf|mpeg|mpg|3gp|3g2|aac|ac3|flac|mp3|m4a|oga|ogg|opus|wav|weba|aiff|jpg|jpeg|png|gif|webp|avif|bmp|ico|svg|woff|woff2|ttf|otf|eot|wasm|bin)(?:$|[\s?#&])/i.test(decoded) ||
      /(?:mime|type|format)=(?:video|audio|image|font)\//i.test(decoded) ||
      /(?:mime|type|format)=(?:application\/vnd\.apple\.mpegurl|application\/x-mpegurl|application\/dash\+xml|application\/ogg|application\/octet-stream|application\/wasm)/i.test(decoded) ||
      /\/(?:manifest|playlist|segments?|chunks?|media|video|audio|track)(?:[/?._-]|$)/i.test(decoded);
  } catch (_) {
    return false;
  }
}

let bridgeSocketSequence = 0;
// A network that silently drops SSE can leave fetch() pending indefinitely.
// Keep the probe short enough to fail over, while allowing a normal Koyeb
// cold start a little time to answer.
const BRIDGE_OPEN_TIMEOUT_MS = 10000;
const BRIDGE_SSE_PROBE_TIMEOUT_MS = 6500;
const BRIDGE_POLL_FETCH_TIMEOUT_MS = 32000;
const BRIDGE_POLL_WAIT_MS = 25000;
const SSE_REPLACEMENT_POLL_FETCH_TIMEOUT_MS = 35000;
const SSE_REPLACEMENT_POLL_WAIT_MS = 25000;

async function replacementFetch(input, init, timeoutMs, phase, signal) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted && !signal?.aborted) {
      const timeoutError = new Error(`${phase} timed out after ${timeoutMs}ms`);
      timeoutError.name = 'TimeoutError';
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    const queryKeys = [...url.searchParams.keys()];
    return `${url.protocol}//${url.host}${url.pathname}${queryKeys.length ? `?keys=${queryKeys.join(',')}` : ''}`;
  } catch (_) {
    return String(value || '').slice(0, 240);
  }
}

function errorDetails(error) {
  return {
    name: error?.name || 'Error',
    message: error?.message || String(error),
    stack: error?.stack ? String(error.stack).split('\n').slice(0, 3).join('\n') : undefined,
  };
}

function dataDetails(value) {
  const isText = typeof value === 'string';
  let bytes = 0;
  if (isText) bytes = new TextEncoder().encode(value).byteLength;
  else if (value?.byteLength != null) bytes = value.byteLength;
  else if (value?.size != null) bytes = value.size;
  return {
    type: isText ? 'text' : value?.constructor?.name || typeof value,
    bytes,
    preview: isText ? value.slice(0, 120).replace(/[\r\n]+/g, '\\n') : undefined,
  };
}

let nexusBridgeDiagnosticChannel;
function emitBridgeDiagnostic(message, details, level = 'info') {
  try {
    nexusBridgeDiagnosticChannel ||= new BroadcastChannel('nexus-diagnostics');
    nexusBridgeDiagnosticChannel.postMessage({
      type: 'nexus-transport-diagnostic', source: 'HTTP bridge', event: message,
      details: details || {}, level, at: Date.now(),
    });
  } catch (_) {}
}

function bridgeLog(message, details) {
  emitBridgeDiagnostic(message, details, 'info');
  try { if (globalThis.localStorage?.getItem('nexus-scramjet-logs') !== '1') return; } catch (_) { return; }
  console.log('%c[Nexus:httpbridge]', 'color:#34d399;font-weight:700', new Date().toISOString(), message, details || '');
}

function bridgeWarn(message, details) {
  emitBridgeDiagnostic(message, details, 'error');
  try { if (globalThis.localStorage?.getItem('nexus-scramjet-logs') !== '1') return; } catch (_) { return; }
  console.warn('%c[Nexus:httpbridge]', 'color:#f97316;font-weight:700', new Date().toISOString(), message, details || '');
}

async function readEvents(response, onEvent, signal, state) {
  if (!response.ok || !response.body) throw new Error(`HTTP event stream failed (${response.status})`);
  bridgeLog('event stream opened', { id: state.id, status: response.status, contentType: response.headers.get('content-type') || '', startedAt: state.startedAt });
  const reader = response.body.getReader();
  const cancelReader = () => { try { reader.cancel(); } catch (_) {} };
  signal.addEventListener('abort', cancelReader, { once: true });
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      state.chunks += 1;
      if (state.mode === 'heartbeat') state.onStreamChunk?.();
      state.streamBytes += value?.byteLength || 0;
      bridgeLog('event stream chunk', { id: state.id, chunk: state.chunks, bytes: value?.byteLength || 0, streamBytes: state.streamBytes });
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() || '';
      for (const frame of frames) {
        state.frames += 1;
        let event = 'message';
        let data = '';
        for (const line of frame.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (data) {
          let payload;
          try {
            payload = JSON.parse(data);
          } catch (error) {
            bridgeWarn('event frame JSON parse failed', { id: state.id, frame: state.frames, event, dataBytes: data.length, error: errorDetails(error) });
            continue;
          }
          state.events += 1;
          if (Number.isFinite(Number(payload?.seq))) state.cursor = Number(payload.seq);
          bridgeLog('event received', {
            id: state.id,
            event,
            sequence: state.events,
            bytes: payload && payload.data ? Math.floor(payload.data.length * 3 / 4) : 0,
            code: payload && payload.code,
            reason: payload && payload.reason,
          });
          try {
            onEvent(event, payload);
          } catch (error) {
            bridgeWarn('event callback threw', { id: state.id, event, error: errorDetails(error) });
            throw error;
          }
        }
      }
    }
  } finally {
    signal.removeEventListener('abort', cancelReader);
  }
  bridgeWarn('event stream ended', { id: state.id, aborted: signal.aborted, openTimedOut: !!state.openTimedOut, chunks: state.chunks, frames: state.frames, events: state.events, streamBytes: state.streamBytes });
}

export default class HttpBridgeTransport {
  constructor(options, websocketBase, pollBase, websocketMode, sseReplacementBase, sseReplacement) {
    const config = options && typeof options === 'object'
      ? options
      : { base: options, websocketBase, pollBase, websocketMode, sseReplacementBase, sseReplacement };
    this.base = String(config?.base || '').replace(/\/+$/, '');
    this.websocketBase = String(config?.websocketBase || this.base).replace(/\/+$/, '');
    this.pollBase = String(config?.pollBase || '').replace(/\/+$/, '');
    this.sseReplacementBase = String(config?.sseReplacementBase || '').replace(/\/+$/, '');
    this.sseReplacement = config?.sseReplacement === true || String(config?.sseReplacement || '').toLowerCase() === '1' || String(config?.sseReplacement || '').toLowerCase() === 'true';
    this.pollOnly = config?.pollOnly === true || String(config?.websocketMode || '').toLowerCase() === 'poll-only';
    this.heartbeatStream = config?.websocketMode === 'heartbeat';
    // Full HTTP mode normally wraps the entire response in JSON/base64. A
    // supplied Bare endpoint lets media use a streaming fast path while all
    // ordinary requests continue through the selected HTTP bridge.
    const mediaBareUrl = config?.mediaBareUrl || config?.bareurl || '';
    this.mediaBare = mediaBareUrl ? new BareTransport(String(mediaBareUrl)) : null;
    this.ready = false;
  }

  async init() {
    if (!this.base) throw new Error('HTTP bridge endpoint is missing');
    this.ready = true;
    bridgeLog('transport initialized', {
      endpoint: safeUrl(this.base),
      websocketEndpoint: safeUrl(this.websocketBase),
      pollEndpoint: this.pollBase ? safeUrl(this.pollBase) : '',
      websocketMode: this.pollOnly ? 'HTTP long polling (direct)' : (this.pollBase ? 'SSE → HTTP long-poll fallback' : (this.websocketBase !== this.base ? 'SSE WebSocket bridge' : 'HTTP bridge event stream')),
      sseReplacement: this.sseReplacement ? safeUrl(this.sseReplacementBase) : 'disabled',
      mediaFastPath: !!this.mediaBare,
      mediaEndpoint: this.mediaBare?.http ? safeUrl(this.mediaBare.http) : '',
      transport: 'HTTP bridge; no browser WebSocket opened',
    });
  }

  async meta() {}

  createSseReplacementStream(opened, signal, remoteUrl) {
    const endpoint = this.sseReplacementBase;
    const id = String(opened?.id || '');
    let cursor = 0;
    let stopped = false;
    let abortHandler = null;

    const closeRemote = () => {
      if (!id || !endpoint) return;
      fetch(`${endpoint}/close/${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        cache: 'no-store',
      }).catch(() => {});
    };

    return new ReadableStream({
      start: (controller) => {
        abortHandler = () => {
          stopped = true;
          closeRemote();
          try { controller.error(signal?.reason || new Error('SSE replacement request aborted')); } catch (_) {}
        };
        if (signal) {
          if (signal.aborted) {
            abortHandler();
            return;
          }
          signal.addEventListener('abort', abortHandler, { once: true });
        }

        (async () => {
          bridgeLog('SSE replacement stream started', { id, url: safeUrl(remoteUrl), endpoint: safeUrl(endpoint) });
          try {
            while (!stopped && !signal?.aborted) {
              const pollUrl = `${endpoint}/poll/${encodeURIComponent(id)}?after=${encodeURIComponent(cursor)}&timeout=${SSE_REPLACEMENT_POLL_WAIT_MS}`;
              const response = await replacementFetch(
                pollUrl,
                { cache: 'no-store', headers: { Accept: 'application/json' } },
                SSE_REPLACEMENT_POLL_FETCH_TIMEOUT_MS,
                'SSE replacement poll',
                signal,
              );
              let payload;
              try {
                payload = await response.json();
              } catch (error) {
                throw new Error(`SSE replacement poll returned invalid JSON: ${error?.message || error}`);
              }
              if (!response.ok) throw new Error(payload?.error || `SSE replacement poll failed (${response.status})`);
              if (!payload || !Array.isArray(payload.chunks)) throw new Error('SSE replacement poll returned an invalid chunk batch');

              let bytes = 0;
              for (const chunk of payload.chunks) {
                const sequence = Number(chunk?.seq);
                if (Number.isFinite(sequence)) cursor = Math.max(cursor, sequence);
                const data = fromBase64(chunk?.data || '');
                bytes += data.byteLength;
                if (data.byteLength) controller.enqueue(data);
              }
              bridgeLog('SSE replacement poll completed', {
                id,
                url: safeUrl(remoteUrl),
                state: payload.state || (payload.done ? 'done' : 'wait'),
                chunks: payload.chunks.length,
                bytes,
                cursor,
                done: !!payload.done,
              });
              if (payload.state === 'error' || payload.error) throw new Error(payload.error || 'upstream SSE request failed');
              if (payload.done || payload.closed) {
                stopped = true;
                controller.close();
                break;
              }
            }
          } catch (error) {
            if (!stopped && !signal?.aborted) {
              bridgeWarn('SSE replacement stream failed', { id, url: safeUrl(remoteUrl), error: errorDetails(error), cursor });
              try { controller.error(error); } catch (_) {}
            }
          } finally {
            if (signal && abortHandler) signal.removeEventListener('abort', abortHandler);
          }
        })();
      },
      cancel: () => {
        stopped = true;
        closeRemote();
        if (signal && abortHandler) signal.removeEventListener('abort', abortHandler);
      },
    });
  }

  async request(remote, method, body, headers, signal, requestOptions = {}) {
    const bytes = await toBytes(body);
    const requestHeaders = withNexusProxyUserAgent(headerObject(headers));
    // Keep byte ranges aligned with the representation returned by the
    // upstream. Fetch decodes compressed bodies, while a Range/Content-Range
    // pair refers to the encoded byte stream; asking for identity avoids
    // partial MP4 responses that stall MSE-based players such as TikTok.
    const hasRange = Object.keys(requestHeaders)
      .some((name) => name.toLowerCase() === 'range');
    if (hasRange) {
      // A browser/request wrapper may already have inserted gzip/br. That is
      // unsafe for byte ranges: the range refers to the encoded representation
      // while Fetch exposes a decoded body. Replace every spelling instead of
      // only adding the header when absent.
      for (const name of Object.keys(requestHeaders)) {
        if (name.toLowerCase() === 'accept-encoding') delete requestHeaders[name];
      }
      requestHeaders['accept-encoding'] = 'identity';
    }
    const useSseReplacement = requestOptions.sseReplacement == null
      ? this.sseReplacement && requestLooksLikeSse(remote, requestHeaders)
      : requestOptions.sseReplacement === true;
    const requestBase = useSseReplacement && this.sseReplacementBase ? this.sseReplacementBase : this.base;
    bridgeLog('HTTP request start', {
      method,
      url: safeUrl(remote.href),
      bodyBytes: bytes.length,
      headerCount: Object.keys(requestHeaders).length,
      range: hasRange,
      sseReplacement: useSseReplacement,
      requestBase: safeUrl(requestBase),
    });

    if (this.mediaBare && requestLooksLikeMedia(remote, requestHeaders, method)) {
      try {
        await this.mediaBare.init();
        const mediaResponse = await this.mediaBare.request(remote, method, body, requestHeaders, signal);
        const mediaStatus = Number(mediaResponse?.status || 0);
        if (mediaStatus >= 200 && mediaStatus <= 499) {
          emitBridgeDiagnostic('media-fast-path', {
            method,
            url: safeUrl(remote.href),
            status: mediaStatus,
            range: hasRange,
            transport: 'Bare HTTP',
            streaming: mediaResponse?.body instanceof ReadableStream,
          }, 'success');
          return mediaResponse;
        }
        throw new Error(`Bare media fast path returned ${mediaStatus || 'an invalid response'}`);
      } catch (error) {
        bridgeWarn('media fast path failed; using HTTP bridge', {
          method,
          url: safeUrl(remote.href),
          range: hasRange,
          error: errorDetails(error),
        });
      }
    }

    const payload = JSON.stringify({
      url: remote.href,
      method,
      headers: requestHeaders,
      body: bytes.length ? toBase64(bytes) : '',
      sseReplacement: useSseReplacement,
    });
    const postOptions = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      // Keep a ranged media request from being satisfied by a stale cached
      // bridge response when a player asks for a different byte interval.
      cache: hasRange ? 'no-store' : 'default',
      signal,
    };
    const legacyRequest = () => fetch(`${requestBase}/request`, postOptions);
    let response;
    let streamedResult = null;
    if (useSseReplacement) {
      // SSE replacement's open response is a compact JSON session descriptor;
      // its event bytes are delivered by the separate polling loop below.
      response = await legacyRequest();
    } else {
      response = await fetch(`${requestBase}/stream`, postOptions);
      if (response.status === 404) {
        const routeError = await response.text().catch(() => '');
        let routeMessage = '';
        try { routeMessage = JSON.parse(routeError)?.error || ''; } catch (_) {}
        // Older backend deployments only know /request. Retry only when that
        // endpoint explicitly says /stream is unknown; never replay an
        // upstream request that actually reached its destination.
        if (routeMessage === 'unknown bridge endpoint') {
          bridgeWarn('streaming bridge endpoint unavailable; using legacy JSON bridge', {
            method, url: safeUrl(remote.href),
          });
          response = await legacyRequest();
        } else {
          throw new Error(`HTTP bridge stream endpoint failed (HTTP 404): ${routeError.slice(0, 180)}`);
        }
      } else {
        if (!response.ok) {
          const errorText = await response.text().catch(() => '');
          let message = '';
          try { message = JSON.parse(errorText)?.error || ''; } catch (_) {}
          throw new Error(message || `HTTP bridge stream endpoint failed (HTTP ${response.status})`);
        }
        const streamType = response.headers.get('content-type') || '';
        if (!/^application\/octet-stream(?:\s*;|$)/i.test(streamType)) {
          throw new Error(`HTTP bridge stream used unexpected content type: ${streamType || '(missing)'}`);
        }
        const streamStartedAt = Date.now();
        streamedResult = await readBridgeStreamResponse(response, method, hasRange);
        bridgeLog('HTTP stream response headers received', {
          method,
          url: safeUrl(remote.href),
          status: streamedResult.status,
          contentType: new Headers(streamedResult.headers).get('content-type') || '',
          contentLength: new Headers(streamedResult.headers).get('content-length') || '',
          initialBodyBytes: streamedResult.initialBodyBytes,
          range: hasRange,
          streaming: !!streamedResult.body,
          elapsedMs: Date.now() - streamStartedAt,
        });
      }
    }
    if (streamedResult) {
      bridgeLog('HTTP request streaming', {
        method,
        url: safeUrl(remote.href),
        status: streamedResult.status,
        initialBodyBytes: streamedResult.initialBodyBytes,
      });
      return streamedResult;
    }
    let result;
    try {
      result = await response.json();
    } catch (_) {
      throw new Error(`HTTP bridge returned non-JSON data (HTTP ${response.status})`);
    }
    if (!result || typeof result !== 'object') throw new Error('HTTP bridge returned an invalid response envelope');
    if (useSseReplacement && result?.kind === 'sse-replacement') {
      const replacementStatus = bridgeResponseStatus(result.status);
      const replacementHeaders = { ...(result.headers || {}) };
      const contentTypeKey = Object.keys(replacementHeaders).find((name) => name.toLowerCase() === 'content-type');
      if (!contentTypeKey) replacementHeaders['content-type'] = result.contentType || 'text/event-stream; charset=utf-8';
      bridgeLog('HTTP request selected SSE replacement', {
        method,
        url: safeUrl(remote.href),
        id: result.id,
        status: result.status,
        contentType: result.contentType || replacementHeaders[contentTypeKey || 'content-type'],
        poll: result.poll ? safeUrl(new URL(result.poll, this.sseReplacementBase + '/').href) : '',
      });
      return {
        body: this.createSseReplacementStream(result, signal, remote.href),
        headers: replacementHeaders,
        status: replacementStatus,
        statusText: result.statusText || '',
      };
    }
    if (!response.ok) {
      bridgeWarn('HTTP request failed', { method, url: safeUrl(remote.href), status: response.status, error: result.error || '' });
      throw new Error(result.error || `HTTP bridge request failed (${response.status})`);
    }
    const resultBytes = fromBase64(result.body || '');
    const resultHeaders = { ...(result.headers || {}) };
    const headerKey = (name) => Object.keys(resultHeaders).find((key) => key.toLowerCase() === name);
    const contentType = String(resultHeaders[headerKey('content-type') || ''] || '').toLowerCase();
    const resultStatus = bridgeResponseStatus(result.status);
    const isByteResponse = resultStatus === 206 || !!headerKey('content-range') || /^(video|audio|image|font)\//.test(contentType) || /(?:mpegurl|dash\+xml|application\/ogg|application\/octet-stream|application\/wasm)/.test(contentType);
    if (isByteResponse) {
      // The bridge has already decoded the base64 envelope into the exact
      // bytes returned by the upstream. If a gateway copied a stale length or
      // encoding header, correct it before the browser's media loader sees it.
      const encodingKey = headerKey('content-encoding');
      if (encodingKey && !/^identity$/i.test(String(resultHeaders[encodingKey] || ''))) {
        delete resultHeaders[encodingKey];
      }
      const lengthKey = headerKey('content-length');
      if (lengthKey) resultHeaders[lengthKey] = String(resultBytes.length);
      if (hasRange) {
        const cacheKey = headerKey('cache-control') || 'cache-control';
        resultHeaders[cacheKey] = 'no-store';
      }
    }
    // 204/205/304 responses are not allowed to carry a body. Twitch uses
    // 204 responses for analytics calls during startup; constructing a
    // Response with bytes here crashes the service-worker fetch handler.
    const noBodyStatus = String(method).toUpperCase() === 'HEAD' || [204, 205, 304].includes(resultStatus);
    const resultResponse = new Response(noBodyStatus ? null : resultBytes, {
      status: resultStatus,
      statusText: result.statusText,
      headers: resultHeaders,
    });
    bridgeLog('HTTP request complete', { method, url: safeUrl(remote.href), status: resultResponse.status, bodyBytes: resultBytes.length });
    return {
      body: noBodyStatus ? null : resultBytes.buffer,
      headers: resultHeaders,
      status: resultResponse.status,
      statusText: resultResponse.statusText,
    };
  }

  connect(url, protocols, requestHeaders, onopen, onmessage, onclose, onerror) {
    requestHeaders = withNexusProxyUserAgent(requestHeaders);
    const state = {
      id: `client-${Date.now().toString(36)}-${++bridgeSocketSequence}`,
      upstreamId: null,
      closed: false,
      abort: new AbortController(),
      events: 0,
      sends: 0,
      chunks: 0,
      frames: 0,
      streamBytes: 0,
      cursor: 0,
      opened: false,
      done: false,
      openTimedOut: false,
      openTimer: null,
      activeDataBase: null,
      startedAt: new Date().toISOString(),
    };

    const notifyClose = (code, reason) => {
      if (state.done) return;
      state.done = true;
      state.closed = true;
      clearTimeout(state.openTimer);
      state.openTimer = null;
      bridgeWarn('WebSocket bridge lifecycle: upstream.close', { id: state.id, upstreamId: state.upstreamId, code: code || 1000, reason: reason || '', mode: state.mode || 'unknown' });
      onclose(code || 1000, reason || '');
      state.abort.abort();
    };

    const notifyError = (error, phase) => {
      bridgeWarn('WebSocket bridge lifecycle: upstream.error', { id: state.id, upstreamId: state.upstreamId, phase, message: error?.message || String(error) });
      onerror(error instanceof Error ? error : new Error(String(error || 'HTTP bridge WebSocket error')));
    };

    const consumeEvent = (event, payload) => {
      if (event === 'open') {
        if (state.opened) return;
        state.opened = true;
        clearTimeout(state.openTimer);
        state.openTimer = null;
        bridgeLog('WebSocket bridge lifecycle: upstream.open', { id: state.id, upstreamId: state.upstreamId, protocol: payload?.protocol || '', mode: state.mode || 'unknown' });
        onopen(payload?.protocol || '');
      } else if (event === 'message') {
        const bytes = fromBase64(payload?.data || '');
        const value = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        // Preserve the WebSocket message type. Twitch IRC/chat frames are
        // text and its parser expects a string. Binary frames stay binary.
        const message = payload?.binary ? value : new TextDecoder().decode(bytes);
        bridgeLog('WebSocket bridge lifecycle: upstream.message', { id: state.id, upstreamId: state.upstreamId, sequence: state.events, binary: !!payload?.binary, mode: state.mode || 'unknown', ...dataDetails(message) });
        onmessage(message);
      } else if (event === 'close') {
        notifyClose(payload?.code || 1000, payload?.reason || '');
      } else if (event === 'error') {
        notifyError(new Error(payload?.message || 'HTTP bridge WebSocket error'), `${state.mode || 'unknown'} event`);
      }
    };

    const fetchWithTimeout = async (input, init, timeoutMs, phase) => {
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      if (state.abort.signal.aborted) controller.abort();
      else state.abort.signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await fetch(input, { ...init, signal: controller.signal });
      } catch (error) {
        if (controller.signal.aborted && !state.abort.signal.aborted) {
          const timeoutError = new Error(`${phase} timed out after ${timeoutMs}ms`);
          timeoutError.name = 'TimeoutError';
          throw timeoutError;
        }
        throw error;
      } finally {
        clearTimeout(timer);
        state.abort.signal.removeEventListener('abort', onAbort);
      }
    };

    const readPollResponse = async (response, phase) => {
      if (!response.ok) throw new Error(`${phase} failed (${response.status})`);
      const contentType = response.headers.get('content-type') || '';
      if (response.status === 204) return { events: [], cursor: state.cursor, closed: false };
      let payload;
      try {
        payload = await response.json();
      } catch (error) {
        throw new Error(`${phase} returned invalid JSON: ${error?.message || error}`);
      }
      if (!payload || !Array.isArray(payload.events)) throw new Error(`${phase} returned an invalid event batch`);
      if (Number.isFinite(Number(payload.cursor))) state.cursor = Math.max(state.cursor, Number(payload.cursor));
      bridgeLog('WebSocket bridge lifecycle: poll.response', { id: state.id, upstreamId: state.upstreamId, status: response.status, contentType, events: payload.events.length, cursor: state.cursor, closed: !!payload.closed });
      return payload;
    };

    const run = async () => {
      try {
        const socketBase = this.pollOnly || this.heartbeatStream ? this.pollBase : this.websocketBase;
        if (!socketBase) throw new Error('HTTP long-poll endpoint is not configured');
        const websocketMode = this.heartbeatStream ? 'Heartbeat binary stream → HTTP polling' : (this.pollOnly ? 'HTTP long polling (direct)' : (this.pollBase ? 'SSE → HTTP long-poll fallback' : (socketBase !== this.base ? 'SSE WebSocket bridge' : 'HTTP bridge event stream')));
        state.mode = this.pollOnly ? 'poll' : (this.pollBase ? 'sse-probing' : 'event-stream');
        state.activeDataBase = socketBase;
        state.openTimer = setTimeout(() => {
          if (state.closed || state.opened || state.done || state.abort.signal.aborted) return;
          state.openTimedOut = true;
          const error = new Error(`HTTP bridge WebSocket upstream open timed out after ${BRIDGE_OPEN_TIMEOUT_MS}ms`);
          bridgeWarn('WebSocket bridge lifecycle: open.timeout', { id: state.id, upstreamId: state.upstreamId, timeoutMs: BRIDGE_OPEN_TIMEOUT_MS, websocketMode });
          state.done = true;
          state.closed = true;
          state.abort.abort();
          onerror(error);
          onclose(1006, error.message);
        }, BRIDGE_OPEN_TIMEOUT_MS);
        bridgeLog('WebSocket bridge lifecycle: open.start', { id: state.id, url: safeUrl(url.href), protocols: protocols || [], headerCount: Object.keys(headerObject(requestHeaders)).length, websocketMode, endpoint: safeUrl(socketBase) });
        const openResponse = await fetchWithTimeout(`${socketBase}/open`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: url.href, protocols, headers: requestHeaders }),
        }, BRIDGE_OPEN_TIMEOUT_MS, 'HTTP bridge open');
        bridgeLog('WebSocket bridge lifecycle: open.response', { id: state.id, status: openResponse.status, ok: openResponse.ok, contentType: openResponse.headers.get('content-type') || '' });
        const opened = await openResponse.json();
        if (!openResponse.ok) {
          bridgeWarn('WebSocket bridge lifecycle: open.rejected', { id: state.id, url: safeUrl(url.href), status: openResponse.status, error: opened.error || '' });
          throw new Error(opened.error || `HTTP bridge open failed (${openResponse.status})`);
        }
        state.upstreamId = opened.id;
        bridgeLog('WebSocket bridge lifecycle: open.accepted', { id: state.id, upstreamId: state.upstreamId, events: opened.events ? safeUrl(new URL(opened.events, socketBase + '/').href) : '', poll: this.pollBase ? safeUrl(`${this.pollBase}/poll/${state.upstreamId}`) : '', protocol: opened.protocol || '', websocketMode });

        const runSse = async () => {
          state.mode = this.heartbeatStream ? 'heartbeat' : 'sse';
          const streamUrl = new URL(opened.events, socketBase + '/');
          if (this.heartbeatStream) streamUrl.searchParams.set('heartbeat', '1');
          bridgeLog('WebSocket bridge lifecycle: sse.start', { id: state.id, upstreamId: state.upstreamId, probeTimeoutMs: BRIDGE_SSE_PROBE_TIMEOUT_MS, endpoint: safeUrl(new URL(opened.events, socketBase + '/').href) });
          const eventController = new AbortController();
          const onAbort = () => eventController.abort();
          state.abort.signal.addEventListener('abort', onAbort, { once: true });
          const probeTimer = setTimeout(() => {
            if (!state.opened && !state.done) {
              bridgeWarn('WebSocket bridge lifecycle: sse.timeout', { id: state.id, upstreamId: state.upstreamId, timeoutMs: BRIDGE_SSE_PROBE_TIMEOUT_MS });
              eventController.abort();
            }
          }, BRIDGE_SSE_PROBE_TIMEOUT_MS);
          let idleTimer;
          state.onStreamChunk = () => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => eventController.abort(), 10000);
          };
          if (this.heartbeatStream) state.onStreamChunk();
          try {
            bridgeLog('WebSocket downstream selected', { mode: state.mode, endpoint: safeUrl(streamUrl.href), fallback: 'HTTP long polling' });
            const eventResponse = await fetch(streamUrl.href, { signal: eventController.signal, cache: 'no-store' });
            if (this.heartbeatStream && !/^application\/octet-stream(?:;|$)/i.test(eventResponse.headers.get('content-type') || '')) {
              await eventResponse.body?.cancel();
              throw new Error('Heartbeat bridge requires application/octet-stream; deploy the updated backend. Falling back to HTTP polling.');
            }
            await readEvents(eventResponse, consumeEvent, eventController.signal, state);
            if (!state.done && !state.closed) throw new Error('SSE event stream ended before the bridge closed');
          } finally {
            clearTimeout(probeTimer);
            clearTimeout(idleTimer);
            state.onStreamChunk = null;
            state.abort.signal.removeEventListener('abort', onAbort);
          }
        };

        const runPoll = async () => {
          if (!this.pollBase) throw new Error('HTTP long-poll endpoint is not configured');
          state.mode = 'poll';
          state.activeDataBase = this.pollBase;
          bridgeLog('WebSocket bridge lifecycle: poll.start', { id: state.id, upstreamId: state.upstreamId, waitMs: BRIDGE_POLL_WAIT_MS, previouslyOpened: state.opened, endpoint: safeUrl(`${this.pollBase}/poll/${state.upstreamId}`) });
          while (!state.closed && !state.done && !state.abort.signal.aborted) {
            const pollUrl = `${this.pollBase}/poll/${encodeURIComponent(state.upstreamId)}?after=${encodeURIComponent(state.cursor)}&timeout=${BRIDGE_POLL_WAIT_MS}`;
            try {
              const pollResponse = await fetchWithTimeout(pollUrl, { cache: 'no-store', headers: { Accept: 'application/json' } }, BRIDGE_POLL_FETCH_TIMEOUT_MS, 'HTTP long-poll');
              const payload = await readPollResponse(pollResponse, 'HTTP long-poll');
              for (const item of payload.events) {
                if (Number.isFinite(Number(item?.seq))) state.cursor = Math.max(state.cursor, Number(item.seq));
                state.events += 1;
                bridgeLog('WebSocket bridge lifecycle: poll.event', { id: state.id, upstreamId: state.upstreamId, event: item?.event || 'message', cursor: state.cursor });
                consumeEvent(item?.event || 'message', item?.data || {});
              }
              if (payload.closed || state.done) break;
            } catch (error) {
              if (state.closed || state.done || state.abort.signal.aborted) break;
              if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
                bridgeLog('WebSocket bridge lifecycle: poll.timeout', { id: state.id, upstreamId: state.upstreamId, timeoutMs: BRIDGE_POLL_FETCH_TIMEOUT_MS });
                continue;
              }
              bridgeWarn('WebSocket bridge lifecycle: poll.failed', { id: state.id, upstreamId: state.upstreamId, error: errorDetails(error) });
              throw error;
            }
          }
        };

        if (this.pollOnly) {
          bridgeLog('WebSocket bridge lifecycle: poll.direct', { id: state.id, upstreamId: state.upstreamId, endpoint: safeUrl(this.pollBase) });
          await runPoll();
        } else {
          try {
            await runSse();
          } catch (sseError) {
            // Polling can replace only the downstream event channel. If the
            // bridge could not create a server-side session, there is nothing
            // for /poll/:id to resume and the original open error is the useful
            // failure to report.
            if (!state.upstreamId || state.closed || state.done || state.abort.signal.aborted && state.opened) throw sseError;
            if (!this.pollBase) throw sseError;
            bridgeWarn('WebSocket bridge lifecycle: sse.failed; switching to long-poll', { id: state.id, upstreamId: state.upstreamId, error: errorDetails(sseError), fallback: safeUrl(this.pollBase) });
            clearTimeout(state.openTimer);
            state.abort = new AbortController();
            state.openTimer = null;
            await runPoll();
          }
        }
      } catch (error) {
        clearTimeout(state.openTimer);
        state.openTimer = null;
        if (!state.closed && !state.done && !state.abort.signal.aborted) {
          bridgeWarn('WebSocket bridge lifecycle: failed', { id: state.id, upstreamId: state.upstreamId, error: errorDetails(error) });
          onerror(error);
          onclose(1006, error.message || 'HTTP bridge disconnected');
        }
      }
    };
    run();

    return [
      async (data) => {
        if (!state.upstreamId || state.closed) {
          bridgeWarn('WebSocket bridge lifecycle: send.rejected', { id: state.id, upstreamId: state.upstreamId, closed: state.closed });
          throw new Error('HTTP bridge WebSocket is not open');
        }
        const bytes = await toBytes(data);
        state.sends += 1;
        bridgeLog('WebSocket bridge lifecycle: send.start', { id: state.id, upstreamId: state.upstreamId, sequence: state.sends, ...dataDetails(data), binary: typeof data !== 'string' });
        const response = await fetch(`${state.activeDataBase || this.websocketBase}/send/${state.upstreamId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: toBase64(bytes), binary: typeof data !== 'string' }),
        });
        if (!response.ok) {
          bridgeWarn('WebSocket bridge lifecycle: send.failed', { id: state.id, upstreamId: state.upstreamId, sequence: state.sends, status: response.status });
          throw new Error(`WebSocket bridge send failed (${response.status})`);
        }
        bridgeLog('WebSocket bridge lifecycle: send.complete', { id: state.id, upstreamId: state.upstreamId, sequence: state.sends, status: response.status });
      },
      async (code = 1000, reason = '') => {
        if (state.closed) return;
        state.closed = true;
        clearTimeout(state.openTimer);
        state.openTimer = null;
        bridgeLog('WebSocket bridge lifecycle: close.start', { id: state.id, upstreamId: state.upstreamId, code, reason });
        state.abort.abort();
        if (state.upstreamId) {
          await fetch(`${state.activeDataBase || this.websocketBase}/close/${state.upstreamId}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code, reason }),
          }).then((response) => {
            bridgeLog('WebSocket bridge lifecycle: close.complete', { id: state.id, upstreamId: state.upstreamId, status: response.status });
          }).catch((error) => {
            bridgeWarn('WebSocket bridge lifecycle: close.failed', { id: state.id, upstreamId: state.upstreamId, error: errorDetails(error) });
          });
        }
      },
    ];
  }
}
