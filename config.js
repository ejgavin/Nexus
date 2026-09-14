// ── Nexus transport config ───────────────────────────────────────────────────
// TRANSPORT_SERVER is the base URL of your bare/wisp backend.
// For local dev this is the same origin; for production set it to wherever
// your server.js is deployed (e.g. 'https://yourapp.koyeb.app').
//
// Override at deploy time by injecting:
//   <script>window.NEXUS_SERVER = 'https://yourserver.com';</script>
// BEFORE this file loads, or just hardcode the URL below.

var _server = (typeof window !== 'undefined' && window.NEXUS_SERVER)
  ? window.NEXUS_SERVER.replace(/\/+$/, '')
  : 'https://somestuffserver.koyeb.app';

// Koyeb serves the app over HTTPS, so the tunnel must use WSS. Keep support
// for plain HTTP local development and for an explicitly supplied ws:// URL.
var _serverHttp = _server.replace(/^ws(s?):/i, 'http$1:');
var _wsProtocol = /^https:/i.test(_serverHttp) ? 'wss' : 'ws';
var _CONFIG = {
  // Wisp WebSocket — handles all proxied TCP connections
  wispurl: _wsProtocol + '://' + _serverHttp.replace(/^https?:\/\//i, '') + '/wisp/',

  // Bare HTTP fallback — handles requests when Wisp isn't available
  bareurl: _serverHttp + '/api/bare/',

  // HTTP-streaming bridge. Full HTTP bridge mode is the default: it carries
  // both page requests and WebSocket traffic without initializing Wisp.
  // The optional WebSockets-only setting intentionally selects hybrid mode.
  bridgeurl: _serverHttp + '/api/wsbridge/',
  // Opt-in SSE WebSocket bridge. Page requests still use bridgeurl; only
  // WebSocket events/sends use this separate backend route when enabled.
  ssebridgeurl: _serverHttp + '/api/ssebridge/',
  // Last-resort WebSocket bridge that uses ordinary JSON long-poll requests.
  // The backend keeps the upstream WebSocket open; the browser only makes
  // normal HTTPS requests, so this can work when SSE is filtered as well.
  pollbridgeurl: _serverHttp + '/api/pollbridge/',
  // Optional replacement for SSE resources requested by proxied websites.
  // When enabled in the workspace, page requests use this ordinary HTTP
  // endpoint so the backend can detect text/event-stream and expose the
  // upstream bytes through JSON long polling instead of browser SSE.
  ssereplacementurl: _serverHttp + '/api/ssereplacement/',
  // Optional DOM cleanup used inside proxied pages. The query-string/UI
  // setting can turn this on without changing the bundled request engine.
  elementRemoval: {
    defaultSelector: 'span.sc-3c372983-24.sc-90a29998-9.jWXiqP.ctujSw',
    defaultText: 'bypass by frogiesarcade.net | discord.gg/unblockedgames'
  },
};

// Scramjet engine config — read by both browser-side ScramjetController
// AND the service worker (via importScripts('/config.js') in 1k123.js).
self.__scramjet$config = {
  prefix: '/math/',
  files: {
    wasm: '/q9vx/sj.wasm.wasm',
    all:  '/q9vx/sj.all.js?build=nexus-v33',
    sync: '/q9vx/sj.sync.js',
  }
};
