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
// Warm only the configured proxy backend, never the destination website.
// DNS/TLS can run while the browser engine starts instead of on first fetch.
if (typeof document !== 'undefined') {
  try {
    var _transportOrigin = new URL(_serverHttp, location.href).origin;
    if (/^https?:/.test(_transportOrigin) && _transportOrigin !== location.origin &&
        window.__nexusPreconnectedServer !== _transportOrigin) {
      var _transportConnection = document.createElement('link');
      _transportConnection.rel = 'preconnect';
      _transportConnection.href = _transportOrigin;
      _transportConnection.crossOrigin = 'anonymous';
      document.head.appendChild(_transportConnection);
      window.__nexusPreconnectedServer = _transportOrigin;
    }
  } catch (_) {}
}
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
  // When enabled, only SSE-shaped requests use this ordinary HTTP endpoint;
  // normal pages and assets remain on the selected page transport.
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
// The nx1 codec uses PeteZah's XOR + three-symbol URL-safe alphabet. Keep
// these functions self-contained: Scramjet serializes them with toString()
// and evaluates them again in page and worker realms.
function nexusLegacyCodecEncode(value) {
  return value ? encodeURIComponent(value) : value;
}

function nexusNx1CodecEncode(value) {
  if (!value) return value;
  var key = 'hypestudy_px_k1';
  var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  var result = 'nx1.';
  for (var i = 0; i < value.length; i++) {
    var code = value.charCodeAt(i) ^ key.charCodeAt(i % key.length);
    result += alphabet[(code >> 12) & 63] + alphabet[(code >> 6) & 63] + alphabet[code & 63];
  }
  return result;
}

function nexusCodecDecode(value) {
  if (!value) return value;
  if (value.slice(0, 4) !== 'nx1.') return decodeURIComponent(value);
  // Browsers can append an unencoded query to an already-rewritten module
  // path, and Scramjet can append a separately encoded hash fragment.
  var suffixAt = value.search(/[?#]/);
  var encoded = value.slice(4, suffixAt < 0 ? undefined : suffixAt);
  if (!encoded || encoded.length % 3 !== 0) throw new URIError('Invalid nx1 URL length');
  var key = 'hypestudy_px_k1';
  var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  var result = '';
  for (var i = 0, position = 0; i < encoded.length; i += 3, position++) {
    var a = alphabet.indexOf(encoded[i]);
    var b = alphabet.indexOf(encoded[i + 1]);
    var c = alphabet.indexOf(encoded[i + 2]);
    if (a < 0 || b < 0 || c < 0) throw new URIError('Invalid nx1 URL symbol');
    result += String.fromCharCode(((a << 12) | (b << 6) | c) ^ key.charCodeAt(position % key.length));
  }
  if (suffixAt >= 0) {
    var suffix = value.slice(suffixAt);
    var hashAt = suffix.indexOf('#');
    var query = hashAt < 0 ? suffix : suffix.slice(0, hashAt);
    if (query) {
      var existingHash = result.indexOf('#');
      var base = existingHash < 0 ? result : result.slice(0, existingHash);
      var originalHash = existingHash < 0 ? '' : result.slice(existingHash);
      result = base + (base.indexOf('?') < 0 ? query : '&' + query.slice(1)) + originalHash;
    }
    if (hashAt >= 0) {
      var fragment = suffix.slice(hashAt + 1);
      result += '#' + (fragment.slice(0, 4) === 'nx1.'
        ? nexusCodecDecode(fragment) : decodeURIComponent(fragment));
    }
  }
  return result;
}

self.__nexusLegacyCodecEncode = nexusLegacyCodecEncode;
self.__nexusNx1CodecEncode = nexusNx1CodecEncode;
self.__nexusCodecDecode = nexusCodecDecode;

function nexusInstallProxyUserAgent(target) {
  var userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36';
  var brands = [
    { brand: 'Google Chrome', version: '155' },
    { brand: 'Chromium', version: '155' },
    { brand: 'Not_A Brand', version: '99' },
  ];
  var fullVersionList = [
    { brand: 'Google Chrome', version: '155.0.0.0' },
    { brand: 'Chromium', version: '155.0.0.0' },
    { brand: 'Not_A Brand', version: '99.0.0.0' },
  ];
  try {
    var nav = target && target.navigator;
    if (!nav) return false;
    var highEntropy = {
      architecture: 'x86', bitness: '64', brands: brands,
      fullVersionList: fullVersionList, mobile: false, model: '',
      platform: 'Windows', platformVersion: '10.0.0',
      uaFullVersion: '155.0.0.0', wow64: false,
    };
    var userAgentData = {
      brands: brands, mobile: false, platform: 'Windows',
      getHighEntropyValues: function (hints) {
        var result = { brands: brands, mobile: false, platform: 'Windows' };
        if (Array.isArray(hints)) hints.forEach(function (hint) {
          if (Object.prototype.hasOwnProperty.call(highEntropy, hint)) result[hint] = highEntropy[hint];
        });
        return Promise.resolve(result);
      },
      toJSON: function () { return { brands: brands, mobile: false, platform: 'Windows' }; },
    };
    function override(name, value) {
      try {
        Object.defineProperty(nav, name, { configurable: true, enumerable: true, get: function () { return value; } });
        return true;
      } catch (_) {
        try {
          Object.defineProperty(Object.getPrototypeOf(nav), name, { configurable: true, get: function () { return value; } });
          return true;
        } catch (_) { return false; }
      }
    }
    var ok = override('userAgent', userAgent);
    override('appVersion', userAgent.replace(/^Mozilla\//, ''));
    override('platform', 'Win32');
    override('vendor', 'Google Inc.');
    override('userAgentData', userAgentData);
    return ok;
  } catch (_) { return false; }
}

self.__nexusInstallProxyUserAgent = nexusInstallProxyUserAgent;
// Give each deployment an independent proxy-route registration. A streaming
// worker left on /math/ cannot hold the next deployment's activation hostage.
// In the CDN SVG entrypoint, embed.html is reparsed into an iframe while its
// browsing-context URL can still report the SVG subdirectory. The SVG wrapper
// injects the canonical repository-root base before this script runs; prefer it
// in the window realm so page-side Scramjet config matches the root-scoped SW.
// In the service-worker realm, window is absent and the worker script's own
// location remains the correct source of its asset base.
var nexusAssetBase = (typeof window !== 'undefined' && window.__NEXUS_SVG_BASE)
  ? String(window.__NEXUS_SVG_BASE)
  : new URL('./', self.location.href).pathname;
self.__nexusProxyPrefix = nexusAssetBase + 'math/_nexus-v159/';
self.__scramjet$config = {
  prefix: self.__nexusProxyPrefix,
  codec: {
    encode: nexusLegacyCodecEncode,
    decode: nexusCodecDecode,
  },
  files: {
    wasm: nexusAssetBase + 'q9vx/sj.wasm.wasm?build=nexus-v159',
    all:  nexusAssetBase + 'q9vx/sj.all.js?build=nexus-v159',
    sync: nexusAssetBase + 'q9vx/sj.sync.js',
  }
};
