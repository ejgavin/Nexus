// Experimental gRPC-Web-backed WebSocket transport.
//
// The bridge uses the browser-compatible gRPC-Web envelope (a one-byte flags
// field plus a four-byte big-endian message length). Open/send/close are unary
// calls. Inbound WebSocket events use one server-streaming response. This is
// intentional: standard gRPC-Web supports unary and server streaming, not
// client/bidirectional streaming, so the browser never opens a WebSocket.

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const OPEN_TIMEOUT_MS = 12000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function concatBytes(left, right) {
  const result = new Uint8Array(left.byteLength + right.byteLength);
  result.set(left, 0);
  result.set(right, left.byteLength);
  return result;
}

function encodeVarint(value) {
  let number = Number(value) >>> 0;
  const bytes = [];
  do {
    let byte = number & 0x7f;
    number >>>= 7;
    if (number) byte |= 0x80;
    bytes.push(byte);
  } while (number);
  return new Uint8Array(bytes);
}

function decodeVarint(bytes, start) {
  let value = 0;
  let shift = 0;
  let offset = start;
  while (offset < bytes.byteLength && shift < 35) {
    const byte = bytes[offset++];
    value += (byte & 0x7f) * (2 ** shift);
    if (!(byte & 0x80)) return { value, offset };
    shift += 7;
  }
  throw new Error('invalid protobuf varint');
}

function key(number, wireType) {
  return encodeVarint((number << 3) | wireType);
}

function fieldString(number, value) {
  const bytes = encoder.encode(String(value));
  return concatBytes(concatBytes(key(number, 2), encodeVarint(bytes.byteLength)), bytes);
}

function fieldBytes(number, value) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value || []);
  return concatBytes(concatBytes(key(number, 2), encodeVarint(bytes.byteLength)), bytes);
}

function fieldBool(number, value) {
  return concatBytes(key(number, 0), encodeVarint(value ? 1 : 0));
}

function fieldUint(number, value) {
  return concatBytes(key(number, 0), encodeVarint(Number(value) || 0));
}

function message(...fields) {
  return fields.filter(Boolean).reduce((result, field) => concatBytes(result, field), new Uint8Array());
}

function parseMessage(bytes) {
  const fields = new Map();
  let offset = 0;
  while (offset < bytes.byteLength) {
    const parsedKey = decodeVarint(bytes, offset);
    offset = parsedKey.offset;
    const number = parsedKey.value >>> 3;
    const wireType = parsedKey.value & 7;
    let value;
    if (wireType === 0) {
      const parsed = decodeVarint(bytes, offset);
      value = parsed.value;
      offset = parsed.offset;
    } else if (wireType === 2) {
      const parsedLength = decodeVarint(bytes, offset);
      offset = parsedLength.offset;
      const end = offset + parsedLength.value;
      if (end > bytes.byteLength) throw new Error('truncated protobuf field');
      value = bytes.slice(offset, end);
      offset = end;
    } else if (wireType === 1) {
      if (offset + 8 > bytes.byteLength) throw new Error('truncated protobuf fixed64 field');
      offset += 8;
      continue;
    } else if (wireType === 5) {
      if (offset + 4 > bytes.byteLength) throw new Error('truncated protobuf fixed32 field');
      offset += 4;
      continue;
    } else {
      throw new Error('unsupported protobuf wire type');
    }
    const list = fields.get(number) || [];
    list.push(value);
    fields.set(number, list);
  }
  return fields;
}

function getString(fields, number, fallback = '') {
  const value = fields.get(number)?.[0];
  return value == null ? fallback : decoder.decode(value);
}

function getBytes(fields, number) {
  const value = fields.get(number)?.[0];
  return value instanceof Uint8Array ? value : new Uint8Array();
}

function getBool(fields, number) {
  return Number(fields.get(number)?.[0] || 0) !== 0;
}

function getUint(fields, number, fallback = 0) {
  const value = fields.get(number)?.[0];
  return value == null ? fallback : Number(value);
}

function getStrings(fields, number) {
  return (fields.get(number) || []).map(value => decoder.decode(value));
}

function frame(payload, flags = 0) {
  const body = payload instanceof Uint8Array ? payload : new Uint8Array(payload || []);
  if (body.byteLength > MAX_MESSAGE_BYTES) throw new Error('gRPC-Web message is too large');
  const result = new Uint8Array(5 + body.byteLength);
  result[0] = flags;
  new DataView(result.buffer).setUint32(1, body.byteLength);
  result.set(body, 5);
  return result;
}

function parseTrailer(bytes) {
  const text = decoder.decode(bytes);
  const status = text.match(/(?:^|\r?\n)grpc-status:\s*([^\r\n]*)/i)?.[1];
  const detail = text.match(/(?:^|\r?\n)grpc-message:\s*([^\r\n]*)/i)?.[1] || '';
  return { status: status == null ? 0 : Number(status), detail };
}

function parseUnary(bytes) {
  let offset = 0;
  let payload = null;
  while (offset < bytes.byteLength) {
    if (offset + 5 > bytes.byteLength) throw new Error('truncated gRPC-Web response');
    const flags = bytes[offset];
    const length = new DataView(bytes.buffer, bytes.byteOffset + offset, 5).getUint32(1);
    offset += 5;
    if (length > MAX_MESSAGE_BYTES || offset + length > bytes.byteLength) throw new Error('invalid gRPC-Web response frame');
    const body = bytes.slice(offset, offset + length);
    offset += length;
    if (flags & 0x80) {
      const trailer = parseTrailer(body);
      if (trailer.status !== 0) throw new Error(`gRPC-Web request failed (${trailer.status})${trailer.detail ? `: ${trailer.detail}` : ''}`);
    } else if (payload === null) {
      payload = body;
    }
  }
  return payload || new Uint8Array();
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch (_) {
    return String(value || '').slice(0, 240);
  }
}

function errorDetails(error) {
  return { name: error?.name || 'Error', message: error?.message || String(error) };
}

let socketSequence = 0;
let diagnosticChannel;

function emitDiagnostic(event, details, level = 'info') {
  try {
    diagnosticChannel ||= new BroadcastChannel('nexus-diagnostics');
    diagnosticChannel.postMessage({
      type: 'nexus-transport-diagnostic',
      source: 'gRPC-Web bridge',
      event,
      details: details || {},
      level,
      at: Date.now(),
    });
  } catch (_) {}
}

function log(message, details) {
  emitDiagnostic(message, details, 'info');
  try {
    if (globalThis.localStorage?.getItem('nexus-scramjet-logs') !== '1') return;
  } catch (_) {
    return;
  }
  console.log('%c[Nexus:grpc-web]', 'color:#f59e0b;font-weight:700', new Date().toISOString(), message, details || '');
}

function warn(message, details) {
  emitDiagnostic(message, details, 'error');
  try {
    if (globalThis.localStorage?.getItem('nexus-scramjet-logs') !== '1') return;
  } catch (_) {
    return;
  }
  console.warn('%c[Nexus:grpc-web]', 'color:#f97316;font-weight:700', new Date().toISOString(), message, details || '');
}

async function toBytes(value) {
  if (value == null) return new Uint8Array();
  if (typeof value === 'string') return encoder.encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new Uint8Array(await new Response(value).arrayBuffer());
}

export default class GrpcWebBridge {
  constructor(options) {
    const config = options && typeof options === 'object' ? options : { grpcurl: options };
    this.url = String(config?.grpcurl || config?.grpcUrl || config?.base || '').replace(/\/+$/, '');
    this.ready = false;
    log('constructed', { endpoint: this.url ? safeUrl(this.url) : '', browserWebSocketOpened: false });
  }

  async init() {
    if (!this.url) throw new Error('gRPC-Web endpoint is not configured');
    let endpoint;
    try { endpoint = new URL(this.url); } catch (_) { throw new Error('gRPC-Web endpoint is not a valid URL'); }
    if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error('gRPC-Web endpoint must use HTTP or HTTPS');
    this.ready = true;
    log('initialized', { endpoint: safeUrl(endpoint.href), protocol: endpoint.protocol, browserWebSocketOpened: false });
  }

  async meta() {}
  async request() { throw new Error('gRPC-Web bridge is only a WebSocket transport'); }

  async rpc(path, payload, timeoutMs = OPEN_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${this.url}/${path.replace(/^\/+/, '')}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/grpc-web+proto',
          'X-Grpc-Web': '1',
          'X-User-Agent': 'nexus-grpc-web-bridge',
        },
        body: frame(payload),
        cache: 'no-store',
        credentials: 'omit',
        signal: controller.signal,
      });
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!response.ok) throw new Error(`gRPC-Web HTTP request failed (${response.status})`);
      return parseUnary(bytes);
    } finally {
      clearTimeout(timer);
    }
  }

  connect(url, protocols, requestHeaders, onopen, onmessage, onclose, onerror) {
    const state = {
      id: `grpc-${Date.now().toString(36)}-${++socketSequence}`,
      target: url.href,
      protocols: protocols || [],
      sessionId: '',
      opened: false,
      closed: false,
      closeNotified: false,
      eventAbort: null,
      openTimer: null,
      buffer: new Uint8Array(),
      messageCount: 0,
    };

    const notifyClose = (code = 1000, reason = '') => {
      if (state.closeNotified) return;
      state.closeNotified = true;
      state.closed = true;
      clearTimeout(state.openTimer);
      state.openTimer = null;
      try { state.eventAbort?.abort(); } catch (_) {}
      emitDiagnostic('grpc.websocket.close', { socketId: state.id, code, reason });
      onclose(code, reason);
    };

    const notifyError = (error, phase) => {
      warn('websocket.error', { socketId: state.id, phase, error: errorDetails(error) });
      onerror(error instanceof Error ? error : new Error(String(error || 'gRPC-Web bridge error')));
    };

    const consume = body => {
      const fields = parseMessage(body);
      const type = getString(fields, 1);
      if (type === 'open') {
        if (state.opened) return;
        state.opened = true;
        clearTimeout(state.openTimer);
        state.openTimer = null;
        log('websocket.open', { socketId: state.id, url: safeUrl(state.target), protocol: getString(fields, 2) });
        emitDiagnostic('grpc.websocket.open', { socketId: state.id, url: safeUrl(state.target), protocol: getString(fields, 2) }, 'success');
        onopen(getString(fields, 2));
      } else if (type === 'message') {
        const bytes = getBytes(fields, 3);
        state.messageCount += 1;
        const data = getBool(fields, 4) ? bytes.buffer : decoder.decode(bytes);
        log('websocket.message', { socketId: state.id, sequence: state.messageCount, bytes: bytes.byteLength, binary: getBool(fields, 4) });
        onmessage(data);
      } else if (type === 'error') {
        notifyError(new Error(getString(fields, 7, 'upstream WebSocket error')), 'upstream event');
      } else if (type === 'close') {
        notifyClose(getUint(fields, 5, 1000) || 1000, getString(fields, 6));
      }
    };

    const readEvents = async () => {
      const controller = new AbortController();
      state.eventAbort = controller;
      try {
        const response = await fetch(`${this.url}/events/${encodeURIComponent(state.sessionId)}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/grpc-web+proto',
            'X-Grpc-Web': '1',
            'X-User-Agent': 'nexus-grpc-web-bridge',
          },
          body: new Uint8Array(),
          cache: 'no-store',
          credentials: 'omit',
          signal: controller.signal,
        });
        if (!response.ok || !response.body) throw new Error(`gRPC-Web event stream failed (${response.status})`);
        log('event stream opened', { socketId: state.id, sessionId: state.sessionId, status: response.status });
        const reader = response.body.getReader();
        while (!state.closed) {
          const { value, done } = await reader.read();
          if (done) break;
          state.buffer = concatBytes(state.buffer, value instanceof Uint8Array ? value : new Uint8Array(value));
          while (state.buffer.byteLength >= 5) {
            const flags = state.buffer[0];
            const length = new DataView(state.buffer.buffer, state.buffer.byteOffset, 5).getUint32(1);
            if (length > MAX_MESSAGE_BYTES) throw new Error('gRPC-Web event frame is too large');
            if (state.buffer.byteLength < 5 + length) break;
            const body = state.buffer.slice(5, 5 + length);
            state.buffer = state.buffer.slice(5 + length);
            if (flags & 0x80) {
              const trailer = parseTrailer(body);
              if (trailer.status !== 0) throw new Error(`gRPC-Web stream failed (${trailer.status})${trailer.detail ? `: ${trailer.detail}` : ''}`);
            } else {
              consume(body);
            }
          }
        }
        if (!state.closed) notifyClose(1006, 'gRPC-Web event stream ended');
      } catch (error) {
        if (!state.closed && error?.name !== 'AbortError') {
          notifyError(error, 'event stream');
          notifyClose(1006, error.message || 'gRPC-Web event stream failed');
        }
      }
    };

    const run = async () => {
      try {
        if (!this.ready) await this.init();
        const openPayload = message(
          fieldString(1, state.target),
          ...state.protocols.map(protocol => fieldString(2, protocol)),
        );
        emitDiagnostic('grpc.websocket.requested', { socketId: state.id, url: safeUrl(state.target), protocols: state.protocols }, 'info');
        log('websocket.open.requested', { socketId: state.id, url: safeUrl(state.target), browserWebSocketOpened: false });
        const opened = await this.rpc('open', openPayload);
        const openFields = parseMessage(opened);
        state.sessionId = getString(openFields, 1);
        if (!state.sessionId) throw new Error('gRPC-Web open response did not include a session id');
        state.openTimer = setTimeout(() => {
          if (!state.opened && !state.closed) {
            const error = new Error(`gRPC-Web bridge open timed out after ${OPEN_TIMEOUT_MS}ms`);
            notifyError(error, 'open timeout');
            notifyClose(1006, error.message);
          }
        }, OPEN_TIMEOUT_MS);
        void readEvents();
      } catch (error) {
        notifyError(error, 'open');
        notifyClose(1006, error.message || 'gRPC-Web bridge failed');
      }
    };
    void run();

    return [
      async data => {
        if (state.closed || !state.opened) throw new Error('gRPC-Web bridge WebSocket is not open');
        const bytes = await toBytes(data);
        await this.rpc(`send/${encodeURIComponent(state.sessionId)}`, message(
          fieldBytes(1, bytes),
          fieldBool(2, typeof data !== 'string'),
        ));
        log('websocket.send', { socketId: state.id, bytes: bytes.byteLength, binary: typeof data !== 'string' });
      },
      async (code = 1000, reason = '') => {
        if (state.closed) return;
        try {
          if (state.sessionId) {
            await this.rpc(`close/${encodeURIComponent(state.sessionId)}`, message(fieldUint(1, code), fieldString(2, reason)), 5000);
          }
        } catch (error) {
          warn('websocket.close-request-failed', { socketId: state.id, error: errorDetails(error) });
        } finally {
          notifyClose(code, reason);
        }
      },
    ];
  }
}
