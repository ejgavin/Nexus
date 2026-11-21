// Keep lifecycle operations independent of Scramjet's globals, imports and
// IndexedDB startup. A waiting worker must be able to take over immediately.
(function installNexusWorkerLifecycle() {
  var build = new URL(self.location.href).searchParams.get('build');
  var skipWaiting = self.skipWaiting.bind(self);
  var claim = self.clients.claim.bind(self.clients);
  var pendingResponses = new Set();
  var retiring = false;
  function releaseResponses() {
    retiring = true;
    Array.from(pendingResponses).forEach(function (release) { release(); });
  }
  // FetchEvent's lifetime includes its streamed body. Finish the old worker's
  // responses only when a verified newer worker is waiting for this scope.
  // This is not a normal-request timeout and does not buffer media in memory.
  function trackResponse(value) {
    return new Promise(function (resolve, reject) {
      var ended = false, reader, controller;
      function release() {
        if (ended) return;
        ended = true; pendingResponses.delete(release);
        if (reader) {
          try { controller.close(); } catch (_) {}
          reader.cancel('Nexus worker upgrade').catch(function () {});
        } else {
          resolve(new Response('Nexus worker is upgrading', { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '1' } }));
        }
      }
      pendingResponses.add(release);
      if (retiring) { release(); return; }
      Promise.resolve(value).then(function (response) {
        if (ended) { if (response.body) response.body.cancel().catch(function () {}); return; }
        if (!response.body || response.status < 200 || response.status > 599) {
          ended = true; pendingResponses.delete(release); resolve(response); return;
        }
        reader = response.body.getReader();
        var stream = new ReadableStream({
          start: function (c) { controller = c; },
          pull: async function (c) {
            try {
              var chunk = await reader.read();
              if (ended) return;
              if (chunk.done) { ended = true; pendingResponses.delete(release); c.close(); }
              else c.enqueue(chunk.value);
            } catch (error) {
              if (!ended) { ended = true; pendingResponses.delete(release); c.error(error); }
            }
          },
          cancel: function (reason) { ended = true; pendingResponses.delete(release); return reader.cancel(reason); }
        });
        resolve(new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers }));
      }).catch(function (error) {
        if (!ended) { ended = true; pendingResponses.delete(release); reject(error); }
      });
    });
  }
  self.addEventListener('fetch', function (event) {
    var respond = event.respondWith.bind(event);
    event.respondWith = function (value) { respond(trackResponse(value)); };
  });
  self.addEventListener('install', function (event) { event.waitUntil(skipWaiting()); });
  self.addEventListener('activate', function (event) { event.waitUntil(claim()); });
  self.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || (data.type !== 'nexus-worker-activate' && data.type !== 'nexus-worker-claim' && data.type !== 'nexus-worker-retire')) return;
    // Only same-origin documents can initiate this worker's lifecycle handoff.
    try { if (!event.source || new URL(event.source.url).origin !== self.location.origin) return; }
    catch (_) { return; }
    if (data.type === 'nexus-worker-retire') {
      var waiting = self.registration.waiting;
      if (waiting && data.build !== build && new URL(waiting.scriptURL).searchParams.get('build') === data.build) releaseResponses();
      return;
    }
    if (data.build !== build) return;
    event.waitUntil((data.type === 'nexus-worker-activate' ? skipWaiting() : claim()).catch(function (error) {
      try { event.source.postMessage({ type: 'nexus-worker-handoff-error', build: build, message: String(error) }); } catch (_) {}
    }));
  });
})();

// Scramjet's service-worker constructor is created after the IDB schema check
// below, but it installs its message listener from that constructor. Chromium
// warns when a service worker first adds a `message` listener after evaluation
// has finished. Install one real listener during initial evaluation and route
// later listeners through it. This keeps Scramjet's handlers intact without
// changing the messages they receive or delaying startup.
(function installEarlyMessageRouter() {
  var nativeAdd = self.addEventListener.bind(self);
  var nativeRemove = self.removeEventListener.bind(self);
  var lateMessageListeners = [];
  var initialEvaluation = true;

  // In some worker implementations the unqualified `addEventListener()`
  // inside a bundled module resolves through EventTarget.prototype rather
  // than the worker-global property. Keep a reference to that prototype so
  // the same early-listener rule applies to both lookup paths.
  var eventTargetPrototype = Object.getPrototypeOf(self);
  while (eventTargetPrototype && typeof eventTargetPrototype.addEventListener !== 'function') {
    eventTargetPrototype = Object.getPrototypeOf(eventTargetPrototype);
  }
  var nativePrototypeAdd = eventTargetPrototype && eventTargetPrototype.addEventListener;
  var nativePrototypeRemove = eventTargetPrototype && eventTargetPrototype.removeEventListener;

  nativeAdd('message', function (event) {
    lateMessageListeners.slice().forEach(function (entry) {
      try {
        if (typeof entry.listener === 'function') entry.listener.call(self, event);
        else if (entry.listener && typeof entry.listener.handleEvent === 'function') entry.listener.handleEvent(event);
      } catch (error) {
        setTimeout(function () { throw error; }, 0);
      }
      if (entry.once) {
        var index = lateMessageListeners.indexOf(entry);
        if (index !== -1) lateMessageListeners.splice(index, 1);
      }
    });
  });

  self.addEventListener = function (type, listener, options) {
    if (type === 'message' && !initialEvaluation) {
      var once = !!(options && typeof options === 'object' && options.once);
      lateMessageListeners.push({ listener: listener, once: once });
      return;
    }
    return nativeAdd(type, listener, options);
  };
  self.removeEventListener = function (type, listener, options) {
    if (type === 'message') {
      lateMessageListeners = lateMessageListeners.filter(function (entry) { return entry.listener !== listener; });
      return;
    }
    return nativeRemove(type, listener, options);
  };

  if (eventTargetPrototype && nativePrototypeAdd && nativePrototypeRemove) {
    try {
      eventTargetPrototype.addEventListener = function (type, listener, options) {
        if (this === self && type === 'message' && !initialEvaluation) {
          var once = !!(options && typeof options === 'object' && options.once);
          lateMessageListeners.push({ listener: listener, once: once });
          return;
        }
        return nativePrototypeAdd.call(this, type, listener, options);
      };
      eventTargetPrototype.removeEventListener = function (type, listener, options) {
        if (this === self && type === 'message') {
          lateMessageListeners = lateMessageListeners.filter(function (entry) { return entry.listener !== listener; });
          return;
        }
        return nativePrototypeRemove.call(this, type, listener, options);
      };
    } catch (_) {
      // Older browsers may expose a non-writable EventTarget prototype. The
      // worker-global wrappers above are still sufficient there.
    }
  }
  initialEvaluation = false;
})();

if (navigator.userAgent.includes('Firefox')) {
  // Older Firefox builds expose crossOriginIsolated as a non-configurable
  // read-only global. Defining it unconditionally aborts service-worker
  // evaluation, which leaves registration stuck at "installing" with no
  // useful page-side error. Only provide the compatibility value when the
  // global can actually be shadowed, and let the native value stand otherwise.
  try {
    var crossOriginDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crossOriginIsolated');
    if (!crossOriginDescriptor || crossOriginDescriptor.configurable) {
      Object.defineProperty(globalThis, 'crossOriginIsolated', {
        value: true,
        writable: false,
        configurable: true,
      });
    }
  } catch (_) {
    // This compatibility hint is optional; never let it prevent the worker
    // from starting on a browser that owns the property already.
  }
}

// ── debug logger ─────────────────────────────────────────────────────────
// The page sends the Scramjet flag with its config. Keep worker diagnostics
// quiet until that flag is explicitly enabled in Settings > Advanced.
var NEXUS_VERBOSE_LOGS = false;
var L = (function () {
  function log(msg)  { if (!NEXUS_VERBOSE_LOGS) return; console.log('%c[Nexus:sw]', 'color:#a78bfa;font-weight:700', msg, arguments.length > 1 ? Array.prototype.slice.call(arguments, 1) : ''); }
  function warn(msg) { console.warn('%c[Nexus:sw]', 'color:#f97316;font-weight:700', msg, arguments.length > 1 ? Array.prototype.slice.call(arguments, 1) : ''); }
  function err(msg)  { console.error('%c[Nexus:sw]', 'color:#ef4444;font-weight:700', msg, arguments.length > 1 ? Array.prototype.slice.call(arguments, 1) : ''); }
  return { log: log, warn: warn, err: err };
})();

// Scramjet writes transport failures straight to console.error(), bypassing
// Nexus's logger and the Advanced > Scramjet diagnostics preference. Keep the
// structured diagnostic events, but hide the bundle's repetitive console
// copies unless the user explicitly enables verbose diagnostics.
(function installScramjetConsoleFilter() {
  ['log', 'warn', 'debug', 'error'].forEach(function (method) {
    var nativeMethod = console[method] && console[method].bind(console);
    if (!nativeMethod) return;
    console[method] = function () {
      if (!NEXUS_VERBOSE_LOGS) {
        var rendered = Array.prototype.slice.call(arguments, 0, 3).map(function (value) {
          if (value && value.stack) return String(value) + ' ' + String(value.stack);
          return String(value || '');
        }).join(' ');
        var bundleNoise = /bare-mux:|ERROR FROM SERVICE WORKER FETCH|CAUGHT ERROR|failed rewriting (?:js|css)|creating new rewriter|using cached rewriter|Event handler of ['"]message['"] event/i.test(rendered);
        var transportStackNoise = /(?:fetch failed|Failed to fetch|AbortError)/i.test(rendered) && /(?:sj\.all\.js|httpbridge\/index\.mjs|hybrid\/index\.mjs|m4thx\/worker\.js)/i.test(rendered);
        if (bundleNoise || transportStackNoise) return;
      }
      nativeMethod.apply(console, arguments);
    };
  });
})();
L.log('SW script evaluating', self.location.href);

var _diagnosticSequence = 0;
function postWorkspaceEvent(message, preferredClientId) {
  message.id = message.id || 'sw-' + Date.now() + '-' + (++_diagnosticSequence);
  message.at = message.at || Date.now();
  var delivery = preferredClientId ? self.clients.get(preferredClientId).then(function (client) {
    if (client) { client.postMessage(message); return true; }
    return false;
  }) : Promise.resolve(false);
  return delivery.then(function (sent) {
    if (sent) return;
    return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clients) {
      clients.forEach(function (client) { try { client.postMessage(message); } catch (_) {} });
    });
  }).catch(function () {});
}

// Import config before the engine so self.__scramjet$config is ready on construction
importScripts('/config.js?build=' + encodeURIComponent(new URL(self.location.href).searchParams.get('build') || 'nexus-v154'));

var _p = ['/q', '9vx/'].join('');
var _f = ['sj', '.all', '.js'].join('');
importScripts(_p + _f);
L.log('scramjet bundle imported');

var _lw = ['$', 'scr', 'amjet', 'Load', 'Worker'].join('');
var _sw = ['Scr', 'amjet', 'Service', 'Worker'].join('');

// ── Deterministic IDB schema repair (must finish before the constructor) ──
// Scramjet opens "$scramjet" at version 1 from several call sites. If an
// older callback-less open won the first-creation race, the database can
// already exist at version 1 with missing stores. Opening version 1 again
// does not run onupgradeneeded, so merely creating stores in that callback
// cannot repair it. Detect that state, remove only the malformed Scramjet
// database, and recreate it at the version Scramjet itself expects.
var _scramjetStores = ['config', 'cookies', 'redirectTrackers', 'referrerPolicies', 'publicSuffixList'];
function ensureScramjetSchema() {
  function createStores(db) {
    _scramjetStores.forEach(function (name) {
      if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
    });
  }
  function openAndCheck() {
    return new Promise(function (resolve) {
      var req;
      try { req = indexedDB.open('$scramjet', 1); }
      catch (error) { resolve({ ok: false, error: error }); return; }
      req.onupgradeneeded = function (event) {
        createStores(event.target.result);
        L.log('IDB schema created/verified from SW');
      };
      req.onsuccess = function (event) {
        var db = event.target.result;
        var missing = _scramjetStores.filter(function (name) {
          return !db.objectStoreNames.contains(name);
        });
        try { db.close(); } catch (_) {}
        resolve({ ok: missing.length === 0, missing: missing });
      };
      req.onerror = function () { resolve({ ok: false, error: req.error }); };
    });
  }
  function removeMalformedDatabase() {
    return new Promise(function (resolve, reject) {
      var req;
      try { req = indexedDB.deleteDatabase('$scramjet'); }
      catch (error) { reject(error); return; }
      req.onblocked = function () {
        L.warn('IDB schema repair is waiting for an older Scramjet connection to close');
      };
      req.onsuccess = function () { resolve(); };
      req.onerror = function () { reject(req.error || new Error('deleteDatabase failed')); };
    });
  }
  return (async function () {
    for (var attempt = 0; attempt < 3; attempt++) {
      var state = await openAndCheck();
      if (state.ok) return true;
      if (attempt === 2) {
        throw state.error || new Error('Scramjet database is missing stores: ' + (state.missing || []).join(', '));
      }
      L.warn('incomplete Scramjet IDB schema detected; rebuilding', {
        attempt: attempt + 1,
        missing: state.missing || [],
        error: state.error && (state.error.message || state.error.name) || null,
      });
      await removeMalformedDatabase();
    }
    return false;
  })();
}

var _schemaReady = ensureScramjetSchema();
var _exports = self[_lw]();
var _engine;
var pendingIframeReferrers = new Map();
function repairTransportHeaders(input) {
  if (!input || input instanceof Headers) return input;
  var entries = Array.isArray(input) ? input : Object.entries(input);
  return Object.fromEntries(entries.map(function (entry) {
    var name = String(entry[0]), value = String(entry[1]);
    if (/[^\u0000-\u00ff]/.test(value)) {
      if (/^(referer|origin)$/i.test(name)) {
        try { value = new URL(value).href; if (/^origin$/i.test(name)) value = new URL(value).origin; } catch (_) {}
      } else if (/^cookie$/i.test(name)) {
        value = value.replace(/[^\u0000-\u007f]+/gu, function (part) { return encodeURIComponent(part); });
      } else {
        // HTTP carries bytes, not JavaScript UTF-16. Keep the UTF-8 payload
        // instead of dropping an entire custom header or replacing characters.
        value = Array.from(new TextEncoder().encode(value), function (byte) { return String.fromCharCode(byte); }).join('');
      }
    }
    return [name, value];
  }));
}
var _engineReady = _schemaReady.then(function () {
  _engine = new _exports[_sw]();
  // Scramjet can receive an iframe navigation with no clientId. Its normal
  // Referer reconstruction then has no WindowClient to inspect. The browser's
  // Request.referrer is still available, but Request(headers) strips Referer
  // because it is a forbidden browser header. Apply it at the BareMux boundary
  // instead, where headers represent the upstream HTTP request.
  var originalTransportFetch = _engine.client.fetch;
  _engine.client.fetch = function (target, options) {
    if (options && options.headers) options = Object.assign({}, options, { headers: repairTransportHeaders(options.headers) });
    var key = String(target && target.href || target);
    var referrer = pendingIframeReferrers.get(key);
    if (!referrer || !options) return originalTransportFetch.call(this, target, options);
    var headers = new Headers(options.headers || {});
    if (!headers.has('Referer')) headers.set('Referer', referrer);
    return originalTransportFetch.call(this, target, Object.assign({}, options, { headers: headers }));
  };
  L.log('ScramjetServiceWorker constructed (after IDB schema verification)');
  return _engine;
});

// _preloadPromise is used by ensureConfig() — resolved immediately since
// config arrives via the 'loadConfig' postMessage from ScramjetController.init()
var _preloadPromise = Promise.resolve();

var _pref = self.__nexusProxyPrefix;
var _legacyPref = '/afsd123k2/';
function decodeApplicationPath(pathname) {
  return self.__nexusCodecDecode(pathname.slice(_pref.length));
}

function encodeApplicationUrl(target, sourceUrl) {
  var sourcePath = '';
  try { sourcePath = new URL(sourceUrl).pathname; } catch (_) {}
  var sourceUsesNx1 = sourcePath.indexOf(_pref + 'nx1.') === 0;
  var sourceUsesLegacy = sourcePath.indexOf(_pref) === 0 && !sourceUsesNx1;
  var useNx1 = sourceUsesNx1 || (!sourceUsesLegacy &&
    _engine && _engine.config && _engine.config.nexusCodecMode === 'nx1');
  return self.location.origin + _pref +
    (useNx1 ? self.__nexusNx1CodecEncode(target) : self.__nexusLegacyCodecEncode(target));
}
var _hydrated = false;
var _configPromise = null;
var _configMessageGeneration = 0;
var _malformedConfigDiscarded = false;

var _adblockHostPattern = /(^|\.)(doubleclick\.net|googlesyndication\.com|googleadservices\.com|adservice\.google\.(com|co\.[a-z]{2})|googletagservices\.com|amazon-adsystem\.com|adsrvr\.org|adnxs\.com|criteo\.com|taboola\.com|outbrain\.com|pubmatic\.com|rubiconproject\.com|openx\.net|casalemedia\.com|33across\.com|sharethrough\.com|yieldmo\.com|moatads\.com|scorecardresearch\.com|quantserve\.com|adform\.net|zedo\.com|smaato\.net|smartadserver\.com|media\.net)$/i;
var _adblockCompatibilityHost = /(^|\.)(youtube\.com|youtube-nocookie\.com|ytimg\.com|googlevideo\.com|googleusercontent\.com|accounts\.google\.com|gstatic\.com|tiktok\.com|tiktokcdn\.com|tiktokcdn-us\.com|ibytedtos\.com|byteoversea\.com|muscdn\.com)$/i;
function _isBlockedAdRequest(url) {
  try {
    var u = new URL(url);
    if (_adblockCompatibilityHost.test(u.hostname)) return false;
    return _adblockHostPattern.test(u.hostname);
  } catch (e) { return false; }
}

function isAppShellRequest(request, url) {
  if (url.origin !== self.location.origin) return false;
  var path = url.pathname;
  if (path.indexOf(_pref) === 0) return false;
  if (path === '/' || path === '/index.html' || path === '/embed' || path === '/embed.html' ||
      path === '/1k123.js' || path === '/config.js' || path === '/worker.js' ||
      path === '/cache-mgr.js' || path === '/logo.png' || path === '/favicon.ico' ||
      path === '/nexus-enhancements.js' || path === '/nexus-enhancements.css' ||
      path === '/nexus-font-obfuscation.js' || path === '/nexus-worker-handoff.js' ||
      path === '/nexus-access-gate.js' || path === '/access-denied.html' ||
      path === '/cinecat-preferences.js' || path === '/proxy-user-agent.mjs' ||
      path === '/plusjakartasans-obf-mappings.json' ||
      path === '/plusjakartasans-obf-reverse-mappings.json' ||
      path === '/fonts/plusjakartasans-obf.woff' ||
      path === '/fonts/plusjakartasans-obf.woff2') return true;
  if (path.indexOf('/assets/') === 0) return true;
  // Local diagnostic pages belong to Nexus, not the destination website.
  // Sending their navigation into leaked-URL recovery can request BareMux
  // before an embed exists and strand the test page at startup.
  if (path.indexOf('/testing/') === 0) return true;
  if (path.indexOf('/q9vx/') === 0) return true;
  if (path.indexOf('/m4thx/') === 0) return true;
  if (path.indexOf('/baremod/') === 0) return true;
  if (path.indexOf('/transport-security/') === 0) return true;
  if (path.indexOf('/e7px/') === 0) return true;
  if (path.indexOf('/l9cx/') === 0) return true;
  if (path.indexOf('/httpbridge/') === 0) return true;
  if (path.indexOf('/hybrid/') === 0) return true;
  if (path.indexOf('/nexus-svg-cdn-experimental/') === 0) return true;
  return false;
}

// The page-side Scramjet bundle contains its own BareMux copy. During a
// normal startup race it retries the SharedWorker handoff once per second,
// but the upstream bundle logs each retry as a warning. Keep the behavior and
// the real invalid-port error intact while moving only those known transient
// messages to debug level so the console remains usable.
// Cache only immutable, versioned engine assets in this worker's memory.
// Never put website responses/cookies in this cache. Bound retained variants
// and discard failures so an interrupted asset load can be retried normally.
var nexusEngineAssets = new Map();
function cachedEngineAsset(key, create) {
  var existing = nexusEngineAssets.get(key);
  if (existing) return existing.then(function (response) { return response.clone(); });
  var pending = Promise.resolve().then(create).then(function (response) {
    if (!response.ok && nexusEngineAssets.get(key) === pending) nexusEngineAssets.delete(key);
    return response;
  }).catch(function (error) {
    if (nexusEngineAssets.get(key) === pending) nexusEngineAssets.delete(key);
    throw error;
  });
  if (nexusEngineAssets.size >= 4) nexusEngineAssets.delete(nexusEngineAssets.keys().next().value);
  nexusEngineAssets.set(key, pending);
  return pending.then(function (response) { return response.clone(); });
}

function loadScramjetBundle(request, url) {
  // A build-less development URL must still revalidate on every load.
  if (!url.searchParams.get('build')) return fetch(request).then(function (response) {
    return quietScramjetRetryWarnings(response, url);
  });
  var key = 'bundle:' + url.href;
  if (request.cache === 'reload' || request.cache === 'no-store') nexusEngineAssets.delete(key);
  return cachedEngineAsset(key, function () {
    return fetch(request).then(function (response) { return quietScramjetRetryWarnings(response, url); });
  });
}

function patchScramjetUrlReader(source) {
  // Reflected script/link URLs must expose the destination, not the proxy
  // route. The bundled reader sliced its current prefix off *any* absolute
  // URL, corrupting already-unwrapped URLs and routes from older deployments.
  // Fix only reads: the URL writer and all network rewriting stay unchanged.
  var needle = 'let r=a(e);if(!r)return e;let i=(0,n.P_)(r.hash.slice(1));return r.hash="",(0,n.P_)(r.href.slice(t.length)+(i?"#"+i:""))';
  var replacement = 'let r=a(e);if(!r)return e;'
    + 'if(r.origin!==location.origin)return e;'
    + 'if(!r.href.startsWith(t)){'
    + 'if(!n.$W.prefix.startsWith("/math/"))return e;'
    + 'let p=/^\\/math\\/(?:_nexus-v[0-9]+\\/)?/.exec(r.pathname);'
    + 'if(!p)return e;t=r.origin+p[0];}'
    + 'let i=(0,n.P_)(r.hash.slice(1));return r.hash="",(0,n.P_)(r.href.slice(t.length)+(i?"#"+i:""))';
  // Fail closed on a future engine bundle: never replace unrelated code.
  var at = source.indexOf(needle);
  if (at < 0 || source.indexOf(needle, at + needle.length) !== -1) return source;
  return source.replace(needle, replacement);
}

function patchScramjetPromiseCatch(source) {
  // Error capture is observational. A catch callback's returned value or
  // promise must reach the chain; swallowing it breaks async fallbacks.
  var needle = 'e.Proxy("Promise.prototype.catch",{apply(e){e.args[0]&&(e.args[0]=new Proxy(e.args[0],{apply(e,t,r){Reflect.apply(e,t,r)}}))}})';
  var fixed = 'e.Proxy("Promise.prototype.catch",{apply(e){e.args[0]&&(e.args[0]=new Proxy(e.args[0],{apply(e,t,r){return Reflect.apply(e,t,r)}}))}})';
  var at = source.indexOf(needle);
  if (at < 0 || source.indexOf(needle, at + needle.length) !== -1) return source;
  return source.replace(needle, fixed);
}

function patchScramjetMuxPortRecovery(source) {
  // Older service workers fail permanently when every open Nexus client
  // returns a MessagePort attached to a stale SharedWorker. Ask current page
  // clients to create a cache-busted SharedWorker and validate that port
  // before giving up. Only patch the exact BareMux function shape we vendor.
  var start = 'async function c(){';
  var end = 'function u(e){';
  var at = source.indexOf(start);
  if (at < 0 || source.indexOf(start, at + start.length) !== -1) return source;
  var endAt = source.indexOf(end, at + start.length);
  if (endAt < 0) return source;
  var original = source.slice(at, endAt);
  if (original.includes('nexus-mux-recover') || !original.includes('Promise.any') || !original.includes('All clients returned an invalid MessagePort.')) return source;
  var replacement = [
    'async function c(nexusAttempt=0){',
    'const clients=await self.clients.matchAll({type:"window",includeUncontrolled:!0});',
    'const requestId=Date.now()+"-"+Math.random().toString(36).slice(2);',
    'const getPort=async(client,type)=>new Promise((resolve,reject)=>{',
    'const channel=new MessageChannel();let settled=false;',
    'const finish=(fn,value)=>{if(settled)return;settled=true;clearTimeout(timer);try{channel.port1.close()}catch{}fn(value)};',
    'const timer=setTimeout(()=>finish(reject,TypeError("timeout")),3000);',
    'channel.port1.onmessage=async event=>{try{await u(event.data);finish(resolve,event.data)}catch(error){finish(reject,error)}};',
    'try{channel.port1.start?.();client.postMessage({type,port:channel.port2,attempt:nexusAttempt,requestId:requestId+"-r"+nexusAttempt},[channel.port2])}catch(error){finish(reject,error)}',
    '});',
    'const normal=clients.map(async client=>{let channel=new MessageChannel();let port=await new Promise((resolve,reject)=>{channel.port1.onmessage=event=>resolve(event.data);try{client.postMessage({type:"getPort",port:channel.port2,requestId:requestId},[channel.port2])}catch(error){reject(error)}});await u(port);return port});',
    'try{return await Promise.race([Promise.any(normal),new Promise((resolve,reject)=>setTimeout(()=>reject(TypeError("timeout")),1000))])}',
    'catch(error){',
    'if(error instanceof AggregateError&&nexusAttempt<2){',
    'try{return await Promise.race([Promise.any(clients.map(client=>getPort(client,"nexus-mux-recover"))),new Promise((resolve,reject)=>setTimeout(()=>reject(TypeError("Nexus mux recovery timeout")),3500))])}',
    'catch(recoveryError){if(nexusAttempt<1)return c(nexusAttempt+1);throw Error("All clients returned an invalid MessagePort after Nexus recovery: "+String(recoveryError&&recoveryError.message||recoveryError))}',
    '}',
    'if(error instanceof AggregateError)throw Error("All clients returned an invalid MessagePort.");',
    'if(nexusAttempt>=4)throw Error("BareMux SharedWorker port unavailable after 5 attempts");',
    'return c(nexusAttempt+1)',
    '}',
    '}'
  ].join('');
  return source.slice(0, at) + replacement + source.slice(endAt);
}

function patchScramjetMuxPortResponder(source) {
  // Validate page-provided ports before transferring them to the service
  // worker. This also repairs handoffs initiated by older active workers that
  // only know the original `getPort` message and cannot request recovery.
  var needle = 'function d(e,t){let r=new i(e,"bare-mux-worker");return t&&s.addEventListener("message",t=>{if("getPort"===t.data.type&&t.data.port){console.debug("bare-mux: recieved request for port from sw");let r=new i(e,"bare-mux-worker");o.call(t.data.port,r.port,[r.port])}}),r.port}';
  var replacement = [
    'const nexusMuxWorkers=[];let nexusMuxRecoverySequence=0;',
    'function nexusCurrentMuxPath(e){let t;try{t=a["bare-mux-path"]||e}catch{return e}try{let r=new URL(e,globalThis.location?.href||"http://localhost/"),n=new URL(t,globalThis.location?.href||"http://localhost/"),b=r.searchParams.get("build");if(b)n.searchParams.set("build",b);return n.origin===globalThis.location?.origin?n.pathname+n.search:n.href}catch{return t}}',
    'function nexusNextMuxPath(e,t){let r=e||"/m4thx/worker.js",n=t?String(t).slice(0,120):Date.now()+"-"+ ++nexusMuxRecoverySequence;try{let e=new URL(r,globalThis.location?.href||"http://localhost/");if(globalThis.__nexusSwBuild)e.searchParams.set("build",globalThis.__nexusSwBuild);e.searchParams.set("muxRecovery",n);return e.origin===globalThis.location?.origin?e.pathname+e.search:e.href}catch{return r+(r.includes("?")?"&":"?")+"muxRecovery="+encodeURIComponent(n)}}',
    'function nexusCreateMuxWorker(e){const t=new i(e,"nexus-bare-mux-v9");return nexusMuxWorkers.push(t),t}',
    'function d(e,t){let r=nexusCreateMuxWorker(e);return t&&s.addEventListener("message",async t=>{if("nexus-mux-recover"===t.data.type&&t.data.port){let p=nexusNextMuxPath(nexusCurrentMuxPath(e),t.data.recoveryId||t.data.requestId);try{a["bare-mux-path"]=p}catch{}let r=nexusCreateMuxWorker(p);try{r.port.start()}catch{}o.call(t.data.port,r.port,[r.port]);return}if("getPort"===t.data.type&&t.data.port){console.debug("bare-mux: recieved request for port from sw");let r=nexusCreateMuxWorker(nexusCurrentMuxPath(e));try{r.port.start()}catch{}try{await u(r.port)}catch{let p=nexusNextMuxPath(nexusCurrentMuxPath(e),t.data.requestId);try{a["bare-mux-path"]=p}catch{}r=nexusCreateMuxWorker(p);try{r.port.start()}catch{}try{await u(r.port)}catch{return}}o.call(t.data.port,r.port,[r.port])}}),r.port}'
  ].join('');
  var at = source.indexOf(needle);
  if (at < 0 || source.indexOf(needle, at + needle.length) !== -1) return source;
  return source.replace(needle, replacement);
}

function patchScramjetModulePreloads(source) {
  // Vite and similar bundlers can preload an ES module before the module
  // graph imports it. Scramjet marks module <script src> URLs and rewritten
  // imports with ?type=module so the service worker rewrites them as modules,
  // but its HTML pass leaves <link rel="modulepreload"> URLs unmarked. That
  // creates two browser module-map entries for the same upstream file (one
  // marked, one not), which can split React's shared dispatcher and trigger
  // invalid-hook-call errors. Give preloads the exact same marker.
  var needle = '"script"===t.name&&"module"===t.attribs.type&&t.attribs.src&&(t.attribs.src=t.attribs.src+"?type=module"),';
  var marker = '"link"===t.name&&/(?:^|\\s)modulepreload(?:\\s|$)/i.test(t.attribs.rel||"")&&t.attribs.href&&!/[?&]type=module(?:&|$)/i.test(t.attribs.href)&&(t.attribs.href+=(t.attribs.href.indexOf("?")<0?"?":"&")+"type=module"),';
  var at = source.indexOf(needle);
  if (at < 0 || source.indexOf(needle, at + needle.length) !== -1 || source.indexOf(marker) !== -1) return source;
  return source.slice(0, at) + marker + source.slice(at);
}

async function quietScramjetRetryWarnings(response, url) {
  if (!response || !response.ok || url.pathname !== '/q9vx/sj.all.js') return response;
  try {
    var source = await response.clone().text();
    // The bundle executes in the proxied page realm, outside the embed's
    // console wrapper. The explicit query flag is the reliable source of
    // truth; proxied localStorage is host-namespaced and may be stale.
    var bundleLogsEnabled = url.searchParams.get('scramjetlogs') === '1';
    var logGate = bundleLogsEnabled ? 'true' : 'false';
    var quiet = patchScramjetModulePreloads(patchScramjetMuxPortRecovery(patchScramjetMuxPortResponder(patchScramjetPromiseCatch(patchScramjetUrlReader(source)))));
    if (quiet !== source && bundleLogsEnabled && quiet.indexOf('modulepreload(?:\\s|$)') !== -1) {
      L.log('aligned modulepreload URLs with ES module imports');
    }

    // Some applications populate iframe.srcdoc with HTML that contains a
    // malformed URL-like value. Scramjet's srcdoc rewriter currently lets
    // that URL constructor exception escape, which aborts the native setter
    // and leaves the proxied page partially initialized. Keep the original
    // srcdoc when that optional rewrite cannot be completed.
    var srcdocRewriteNeedle = '{fn:(e,t,r)=>(0,i.Qs)(e,r,{origin:new URL(t.origin.origin),base:new URL(t.origin.origin)},!0),srcdoc:["iframe"]}';
    var srcdocRewriteSafe = '{fn:(e,t,r)=>{try{return(0,i.Qs)(e,r,{origin:new URL(t.origin.origin),base:new URL(t.origin.origin)},!0)}catch{try{let n=new URL(self.location.href);return(0,i.Qs)(e,r,{origin:n,base:n},!0)}catch{return e}}},srcdoc:["iframe"]}';
    if (quiet.indexOf(srcdocRewriteNeedle) !== -1) {
      quiet = quiet.replace(srcdocRewriteNeedle, srcdocRewriteSafe);
      if (bundleLogsEnabled) L.log('guarded malformed iframe srcdoc rewriting');
    }

    // TikTok sometimes emits JSON-LD in a script element without a reliable
    // type attribute after its HTML has passed through an upstream renderer.
    // Scramjet treats an untyped script as JavaScript, so a perfectly valid
    // JSON document then reaches the JS parser and produces a rewrite error.
    // Keep structured-data blocks byte-for-byte intact; they are metadata, not
    // executable code. The guard is deliberately content-based as well as
    // type-based because the missing type is what triggered the observed
    // failure in TikTok's document.
    var structuredDataNeedle = 'if("script"===t.name&&/(application|text)\\/javascript|module|undefined/.test(t.attribs.type)&&void 0!==t.children[0]){';
    var structuredDataSafe = 'if("script"===t.name&&/(application|text)\\/javascript|module|undefined/.test(t.attribs.type)&&void 0!==t.children[0]&&!/^\\s*(?:\\uFEFF)?\\{[\\s\\S]{0,512}"(?:@context|@type)"\\s*:/.test(t.children[0].data||"")){';
    if (quiet.indexOf(structuredDataNeedle) !== -1) {
      quiet = quiet.replace(structuredDataNeedle, structuredDataSafe);
      if (bundleLogsEnabled) L.log('preserving untyped structured-data script blocks');
    }

    // Scramjet's generated HTML loader calls loadAndHook() before the
    // Hyperbeam document's own scripts execute. Some Hyperbeam pages ask the
    // loader to set the realm on an object during that gap, so installing the
    // helper only from the later handleResponse event is too late. Put the
    // same small compatibility helper directly before the loader's cookie and
    // loadAndHook statements. This stays inside the generated page realm and
    // runs before the first proxied application script.
    var realmPreamble =
      '(function(){try{var o=globalThis.Object,p=o&&o.prototype,k="$scramjet$setrealm",s=Symbol.for("scramjet realm pollutant");if(p&&typeof p[k]!=="function"){Object.defineProperty(p,k,{value:function(r){try{Object.defineProperty(this,s,{value:r,writable:false,configurable:true,enumerable:false})}catch(_){ }return this},writable:true,configurable:true,enumerable:false})}}catch(_){}})();' +
      '(function(){try{var w=globalThis;if(w&&!w.__nexusPopupPreamble){var b=function(v,t){try{w.parent&&w.parent.postMessage({type:"nexus-popup-blocked",url:String(v||""),target:String(t||""),source:"scramjet-early-window.open"},"*")}catch(_){ }return null};Object.defineProperty(w,"__nexusPopupPreamble",{value:1,configurable:false});Object.defineProperty(w,"open",{configurable:true,enumerable:true,get:function(){return b},set:function(){}})}}catch(_){}})();';
    var loaderMarker = 'self.COOKIE = ${r};';
    var realmPreambleAdded = quiet.indexOf(loaderMarker) !== -1;
    if (realmPreambleAdded) {
      quiet = quiet.replace(loaderMarker, realmPreamble + '\n\t\t' + loaderMarker);
      if (bundleLogsEnabled) L.log('added early Scramjet realm preamble to generated HTML loader');
    }

    // Scramjet's DOM/open module normally turns window.open() into another
    // browsing context. That still escapes the workspace even when the outer
    // embed has capture-phase click handlers, because scripts can call it
    // directly and can do so before the embed's load observer runs. Make the
    // popup policy unconditional inside the generated page runtime: return
    // the same null value browsers use for a blocked popup and report the
    // attempt to the parent for diagnostics. Ordinary same-tab navigation is
    // unaffected; only the creation of a new browsing context is blocked.
    // Do not rely on the exact local variable that the minifier happened to
    // choose for the open-module. Earlier builds used `let nxRaw`, while
    // later Scramjet builds can rename it. Match the Proxy registration point
    // instead and put the hard stop at the beginning of its apply handler.
    // This catches window.open() from page scripts before Scramjet can create
    // a wrapped window or a new browsing context.
    var popupHardMarker = 'nxPopupHardBlock';
    if (quiet.indexOf(popupHardMarker) === -1) {
      var popupOpenFunctionNeedle = 'function s(e){e.Proxy("window.open",{apply(t){';
      var popupOpenRegistrationNeedle = 'e.Proxy("window.open",{apply(t){';
      var popupHardPrefix = 'var nxPopupHardBlock=1;var nxPopupValue=t.args&&t.args.length?t.args[0]:"";try{self.parent.postMessage({type:"nexus-popup-blocked",url:String(nxPopupValue||""),source:"scramjet-window.open"},"*")}catch(nxPopupError){}return t.return(null);';
      if (quiet.indexOf(popupOpenFunctionNeedle) !== -1) {
        quiet = quiet.replace(popupOpenFunctionNeedle, popupOpenFunctionNeedle + popupHardPrefix);
        if (bundleLogsEnabled) L.log('installed hard popup-blocker in Scramjet window.open module');
      } else if (quiet.indexOf(popupOpenRegistrationNeedle) !== -1) {
        quiet = quiet.replace(popupOpenRegistrationNeedle, popupOpenRegistrationNeedle + popupHardPrefix);
        if (bundleLogsEnabled) L.log('installed fallback popup-blocker in Scramjet window.open module');
      }
    }
    if (!bundleLogsEnabled) {
      quiet = '(function(){var c=globalThis.console;if(!c)return;["log","warn","debug","error"].forEach(function(m){var n=c[m];if(typeof n!=="function")return;c[m]=function(){var s=Array.prototype.slice.call(arguments,0,3).map(function(v){return v&&v.stack?String(v)+" "+String(v.stack):String(v||"")}).join(" ");if(/bare-mux:|ERROR FROM SERVICE WORKER FETCH|CAUGHT ERROR|failed rewriting|creating new rewriter|using cached rewriter/i.test(s))return;return n.apply(this,arguments)}})})();\n' + quiet;
      // The captured-error helper keeps a reference to console.warn during
      // bundle initialization, so filtering console alone is not enough.
      // Disable that helper directly while retaining all normal runtime
      // behavior and the opt-in diagnostics path.
      quiet = quiet.replace('t.$scramerr=function(e){r("CAUGHT ERROR",e)}', 't.$scramerr=function(e){}');
      quiet = quiet.replace('I.$scramerr=function(A){g("CAUGHT ERROR",A)}', 'I.$scramerr=function(A){}');
    }
    quiet = quiet
      // Scramjet bundles its own BareMux implementation inside sj.all.js.
      // Keep each SharedWorker owner alive after its MessagePort is handed to
      // the service worker; otherwise some profiles collect the owner and the
      // service worker sees an invalid, permanently silent port. This is the
      // same lifetime guarantee used by Nexus's standalone BareMux copy.
      .replace('async sendMessage(e,t){', 'async sendMessage(e,t,nexusRetry=0){')
      .replace('}catch{return console.warn("bare-mux: Failed to get a ping response from the worker within 1.5s. Assuming port is dead."),this.createChannel(),await this.sendMessage(e,t)}', '}catch{if(nexusRetry>=4)throw Error("BareMux SharedWorker ping failed after 5 attempts");return console.warn("bare-mux: Failed to get a ping response from the worker within 1.5s. Assuming port is dead."),this.createChannel(nexusNextMuxPath(nexusCurrentMuxPath("/m4thx/worker.js")),!1),await this.sendMessage(e,t,nexusRetry+1)}')
      .replace('console.warn("bare-mux: failed to get a bare-mux SharedWorker MessagePort within 1s, retrying")', logGate + ' && console.debug("[Nexus:mux] SharedWorker port not ready after 1s; retrying")')
      .replace('console.warn("bare-mux: Failed to get a ping response from the worker within 1.5s. Assuming port is dead.")', logGate + ' && console.debug("[Nexus:mux] worker ping timed out; recreating the port")')
      .replace('f.warn("Creating SingletonBox")', logGate + ' && f.warn("Creating SingletonBox")')
      .replace('l.log("initializing scramjet client")', logGate + ' && l.log("initializing scramjet client")')
      .replace('o.log("config loaded")', logGate + ' && o.log("config loaded")')
      .replace('i.log("navigated to",e)', logGate + ' && i.log("navigated to",e)')
      .replace('console.debug("bare-mux: setting localStorage bare-mux-path to",e)', logGate + ' && console.debug("bare-mux: setting localStorage bare-mux-path to",e)')
      .replace('console.debug("bare-mux: got localStorage bare-mux-path:",e)', logGate + ' && console.debug("bare-mux: got localStorage bare-mux-path:",e)')
      .replace('console.debug("bare-mux: recieved request for port from sw")', logGate + ' && console.debug("bare-mux: received port request from sw")')
      // This version banner carries no diagnostic state and runs in every
      // rewritten child realm, where the parent console wrapper cannot see it.
      .replace('console.debug("bare-mux: running v2.1.7 (build c56d286)")', 'void 0');
    if (quiet === source) return response;
    var headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    headers.delete('etag');
    L.log('quieted Scramjet/BareMux console diagnostics in page bundle');
    return new Response(quiet, { status: response.status, statusText: response.statusText, headers: headers });
  } catch (error) {
    L.warn('could not quiet Scramjet/BareMux retry warnings; serving original bundle', error);
    return response;
  }
}

function delay(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

function configReady(c) {
  return !!(
    c &&
    typeof c.prefix === 'string' &&
    c.prefix.length > 0 &&
    c.files &&
    typeof c.files.wasm === 'string' && c.files.wasm.length > 0 &&
    typeof c.files.all === 'string' && c.files.all.length > 0 &&
    typeof c.files.sync === 'string' && c.files.sync.length > 0
  );
}

// NOTE: The Scramjet-internal ScramjetServiceWorker class ("_engine") has NO
// setConfig() method on the SW side — only the browser-side ScramjetController
// has that. On the SW side, config is a plain public field, set either by
// Scramjet's own internal message listener (this.config = e.config) or by
// its loadConfig() method, which reads from IndexedDB. We mirror that exact
// pattern here — direct field assignment, no setConfig calls.
//
// IMPORTANT: there used to be a reactive indexedDB.deleteDatabase('$scramjet')
// call here that fired when loadConfig() threw a stale-schema NotFoundError.
// It was removed — it self-deadlocked. The SAME loadConfig() call that just
// threw the error had already opened (and left open — scramjet's bundled IDB
// wrapper doesn't close it) a connection to "$scramjet". Trying to delete the
// database moments later, in that same SW, hit onblocked against scramjet's
// own just-opened connection — not "another tab" despite the browser's
// generic wording. Since we have no handle to close scramjet's internal
// connection, that delete request could never complete, and it kept
// lingering in the background blocking every subsequent indexedDB.open()
// call on "$scramjet" from anyone — a real deadlock, not just noise.
// The wipe now happens ONLY proactively, in embed.html, before any scramjet
// script has loaded and before anything has a connection open yet.

async function hydrateFromIdb() {
  if (configReady(_engine.config)) {
    _hydrated = true;
    L.log('hydrateFromIdb(): config already ready, skipping');
    return true;
  }
  L.log('hydrateFromIdb(): starting retry loop');

  // The page must finish transport negotiation and persist its config before
  // Scramjet can hydrate it. On a cold profile that can take several seconds,
  // especially while an old SharedWorker is being replaced. A short retry
  // loop made the first /math request fail even though the page recovered.
  for (var i = 0; i < 160; i++) {
    var generationAtAttempt = _configMessageGeneration;
    try {
      await _engine.loadConfig();
      if (configReady(_engine.config)) {
        _hydrated = true;
        L.log('hydrateFromIdb(): config ready after ' + (i + 1) + ' attempt(s)');
        return true;
      }
    } catch (e) {
      var errorText = e && e.message ? String(e.message) : String(e || '');
      var malformed = !configReady(_engine && _engine.config) &&
        /startsWith|prefix|files|codec|undefined/i.test(errorText);
      if (malformed && !_malformedConfigDiscarded && generationAtAttempt === _configMessageGeneration) {
        _malformedConfigDiscarded = true;
        _engine.config = undefined;
        try {
          await discardMalformedScramjetConfig();
          L.warn('hydrateFromIdb(): discarded malformed stale config; waiting for the current embed config');
        } catch (discardError) {
          L.warn('hydrateFromIdb(): could not discard malformed stale config', discardError);
        }
      }
      if (e && (e.name === 'NotFoundError' || (e.message && e.message.indexOf('object store') !== -1))) {
        // Stale "$scramjet" schema. Can't safely self-heal from here (see
        // note above) — this should have already been fixed by embed.html's
        // proactive wipe on page load. If you're seeing this, either that
        // wipe hasn't run yet for this build, or something re-created a
        // stale db after it ran. Bump NEXUS_IDB_SCHEMA in embed.html and
        // reload.
        L.err('hydrateFromIdb(): stale-schema NotFoundError — needs the page-side proactive wipe in embed.html, cannot self-heal from the SW', e.message);
      } else if (e && !malformed) {
        L.warn('hydrateFromIdb(): loadConfig() attempt ' + (i + 1) + ' threw', e.message || e);
      }
    }
    await delay(50);
  }
  L.err('hydrateFromIdb(): exhausted 40 attempts, giving up');
  return false;
}

// ScramjetController.init() normally writes this object before posting its
// loadConfig message. A profile with an empty or stale database can lose that
// ordering, leaving loadConfig() to read an empty config forever. Persist the
// received payload first, then use Scramjet's own loadConfig() path so its
// internal global configuration synchronization still runs.
function persistConfigToIdb(config) {
  return new Promise(function (resolve, reject) {
    var request;
    try { request = indexedDB.open('$scramjet', 1); }
    catch (error) { reject(error); return; }
    request.onerror = function () {
      reject(request.error || new Error('opening Scramjet database failed'));
    };
    request.onupgradeneeded = function (event) {
      var db = event.target.result;
      _scramjetStores.forEach(function (name) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      });
    };
    request.onsuccess = function () {
      var db = request.result;
      var transaction;
      try {
        transaction = db.transaction('config', 'readwrite');
        transaction.objectStore('config').put(config, 'config');
      } catch (error) {
        try { db.close(); } catch (_) {}
        reject(error);
        return;
      }
      transaction.oncomplete = function () {
        try { db.close(); } catch (_) {}
        resolve(true);
      };
      transaction.onerror = function () {
        try { db.close(); } catch (_) {}
        reject(transaction.error || new Error('writing Scramjet config failed'));
      };
      transaction.onabort = function () {
        try { db.close(); } catch (_) {}
        reject(transaction.error || new Error('writing Scramjet config was aborted'));
      };
    };
  });
}

// Persist a Scramjet-owned store value without touching Nexus's own storage.
// Site-data clearing uses this for the in-memory cookie jar after removing
// only cookies visible to the selected real hostname.
function persistScramjetStoreValue(storeName, value) {
  return new Promise(function (resolve, reject) {
    var request;
    try { request = indexedDB.open('$scramjet', 1); }
    catch (error) { reject(error); return; }
    request.onerror = function () {
      reject(request.error || new Error('opening Scramjet database failed'));
    };
    request.onupgradeneeded = function (event) {
      var db = event.target.result;
      _scramjetStores.forEach(function (name) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      });
    };
    request.onsuccess = function () {
      var db = request.result;
      var transaction;
      try {
        transaction = db.transaction(storeName, 'readwrite');
        transaction.objectStore(storeName).put(value, storeName);
      } catch (error) {
        try { db.close(); } catch (_) {}
        reject(error);
        return;
      }
      transaction.oncomplete = function () {
        try { db.close(); } catch (_) {}
        resolve(true);
      };
      transaction.onerror = function () {
        try { db.close(); } catch (_) {}
        reject(transaction.error || new Error('writing Scramjet ' + storeName + ' failed'));
      };
      transaction.onabort = function () {
        try { db.close(); } catch (_) {}
        reject(transaction.error || new Error('writing Scramjet ' + storeName + ' was aborted'));
      };
    };
  });
}

// A previous build can leave a partially-written config object in the
// Scramjet store. Scramjet assigns that object globally before trying to load
// the WASM file, so one missing path becomes an opaque "undefined.startsWith"
// exception. Remove only the bad config record; cookies and the other stores
// are left untouched. The current embed will write a fresh config through
// engine.init().
function discardMalformedScramjetConfig() {
  return new Promise(function (resolve, reject) {
    var request;
    try { request = indexedDB.open('$scramjet', 1); }
    catch (error) { reject(error); return; }
    request.onerror = function () {
      reject(request.error || new Error('opening Scramjet database failed'));
    };
    request.onsuccess = function () {
      var db = request.result;
      var transaction;
      try {
        transaction = db.transaction('config', 'readwrite');
        transaction.objectStore('config').delete('config');
      } catch (error) {
        try { db.close(); } catch (_) {}
        reject(error);
        return;
      }
      transaction.oncomplete = function () {
        try { db.close(); } catch (_) {}
        resolve(true);
      };
      transaction.onerror = function () {
        try { db.close(); } catch (_) {}
        reject(transaction.error || new Error('discarding malformed Scramjet config failed'));
      };
      transaction.onabort = function () {
        try { db.close(); } catch (_) {}
        reject(transaction.error || new Error('discarding malformed Scramjet config was aborted'));
      };
    };
  });
}

var _siteDataClearQueue = Promise.resolve();

function clearCookiesForSite(siteUrl) {
  _siteDataClearQueue = _siteDataClearQueue.catch(function () {}).then(async function () {
    await _engineReady;
    var target = new URL(siteUrl);
    if (!/^https?:$/.test(target.protocol)) throw new Error('site data can only be cleared for HTTP(S) sites');
    var hostname = target.hostname.toLowerCase().replace(/\.$/, '');
    var jar = _engine && _engine.cookieStore;
    if (!jar || !jar.cookies) throw new Error('Scramjet cookie store is not ready');

    var removed = 0;
    Object.keys(jar.cookies).forEach(function (key) {
      var cookie = jar.cookies[key] || {};
      var domain = String(cookie.domain || '').toLowerCase().replace(/^\./, '').replace(/\.$/, '');
      // Remove cookies that the selected site can actually receive: its own
      // host cookies and parent-domain cookies. Unrelated sites remain intact.
      if (!domain || (hostname !== domain && hostname.indexOf('.' + domain) === -1)) return;
      delete jar.cookies[key];
      removed++;
    });

    // The bundled cookie handler stores the dumped jar as an object in IDB;
    // keep that same representation so a later Scramjet load sees exactly the
    // format it expects.
    await persistScramjetStoreValue('cookies', JSON.parse(jar.dump()));
    return { cookies: removed, hostname: hostname };
  });
  return _siteDataClearQueue;
}

// Seed only the explicitly requested Aether preference cookie. This is kept
// separate from site-data clearing and is restricted to Aether so the embed
// cannot use this message as a general cookie writer.
function setAetherPreferencesCookie(siteUrl, cookieString) {
  return (async function () {
    await _engineReady;
    var target = new URL(siteUrl);
    if (!/^https?:$/.test(target.protocol) || !/(^|\.)aether\.ist$/i.test(target.hostname)) {
      throw new Error('Aether preference seeding requires an aether.ist URL');
    }
    if (!cookieString || String(cookieString).split('=', 1)[0].trim() !== '__MW::preferences') {
      throw new Error('unexpected Aether preference cookie name');
    }
    var jar = _engine && _engine.cookieStore;
    if (!jar || !jar.cookies || typeof jar.setCookies !== 'function') {
      throw new Error('Scramjet cookie store is not ready');
    }

    var cookieName = '__MW::preferences';
    // Keep the requested, easy-to-inspect Nexus key. Scramjet's stock
    // CookieStore normally uses "domain@path@name" as its object key; the
    // key is only an index, so using this stable alias does not change the
    // cookie matching rules stored on the record itself.
    var requestedKey = 'aether.ist@__MW::preferences';
    var existingKey = null;
    Object.keys(jar.cookies).some(function (key) {
      var cookie = jar.cookies[key] || {};
      var domain = String(cookie.domain || '').toLowerCase().replace(/^\./, '').replace(/\.$/, '');
      if (String(cookie.name || '') !== cookieName) return false;
      if (!domain || (target.hostname !== domain && target.hostname.indexOf('.' + domain) === -1)) return false;
      existingKey = key;
      return true;
    });
    if (existingKey) {
      if (existingKey !== requestedKey) {
        jar.cookies[requestedKey] = jar.cookies[existingKey];
        delete jar.cookies[existingKey];
        await persistScramjetStoreValue('cookies', JSON.parse(jar.dump()));
        return { set: 0, skipped: 1, migrated: 1, key: requestedKey, hostname: target.hostname };
      }
      return { set: 0, skipped: 1, migrated: 0, key: requestedKey, hostname: target.hostname };
    }

    jar.setCookies([String(cookieString)], target);
    var createdKey = Object.keys(jar.cookies).find(function (key) {
      var cookie = jar.cookies[key] || {};
      var domain = String(cookie.domain || '').toLowerCase().replace(/^\./, '').replace(/\.$/, '');
      return String(cookie.name || '') === cookieName &&
        (domain === 'aether.ist' || domain.endsWith('.aether.ist'));
    });
    if (createdKey && createdKey !== requestedKey) {
      jar.cookies[requestedKey] = jar.cookies[createdKey];
      delete jar.cookies[createdKey];
    }
    await persistScramjetStoreValue('cookies', JSON.parse(jar.dump()));
    return { set: 1, skipped: 0, migrated: 0, key: requestedKey, hostname: target.hostname };
  })();
}

// This cookie is a fixed, site-specific preference requested for Krillion.
// Keep this worker message separate from the Aether writer so it cannot become
// an arbitrary cross-origin cookie-setting interface.
var _krillionLowPowerSeedPromise = null;
function forceKrillionLowPowerCookie(siteUrl) {
  return (async function () {
    await _engineReady;
    var target = new URL(siteUrl);
    if (!/^https?:$/.test(target.protocol) || !/(^|\.)krillion\.io$/i.test(target.hostname)) {
      throw new Error('Krillion cookie seeding requires a krillion.io URL');
    }
    var jar = _engine && _engine.cookieStore;
    if (!jar || typeof jar.setCookies !== 'function') throw new Error('Scramjet cookie store is not ready');
    var cookie = 'krillion-low-power=1; Domain=.krillion.io; Path=/; Max-Age=31536000; Secure; SameSite=Lax';
    var matches = [];
    Object.keys(jar.cookies || {}).forEach(function (key) {
      var current = jar.cookies[key] || {};
      var domain = String(current.domain || '').toLowerCase().replace(/^\./, '').replace(/\.$/, '');
      var normalizedKey = String(key).toLowerCase();
      var isKrillionCookie = normalizedKey === 'krillion.io@krillion-low-power' ||
        normalizedKey.endsWith('@krillion.io@krillion-low-power') ||
        String(current.name || '') === 'krillion-low-power';
      if (isKrillionCookie && (!domain || domain === 'krillion.io' || domain.endsWith('.krillion.io'))) matches.push(key);
    });
    if (matches.length === 1 && String(jar.cookies[matches[0]].value) === '1') {
      return { set: 0, hostname: target.hostname, name: 'krillion-low-power' };
    }
    // Remove stale values/path variants first so the browser cannot send both
    // krillion-low-power=0 and krillion-low-power=1 on the same request.
    matches.forEach(function (key) { delete jar.cookies[key]; });
    jar.setCookies([cookie], target);
    await persistScramjetStoreValue('cookies', JSON.parse(jar.dump()));
    return { set: 1, hostname: target.hostname, name: 'krillion-low-power' };
  })();
}

function setKrillionLowPowerCookie(siteUrl) {
  if (_krillionLowPowerSeedPromise) return _krillionLowPowerSeedPromise;
  _krillionLowPowerSeedPromise = forceKrillionLowPowerCookie(siteUrl).finally(function () {
    _krillionLowPowerSeedPromise = null;
  });
  return _krillionLowPowerSeedPromise;
}

async function ensureConfig() {
  await _engineReady;
  if (_hydrated && configReady(_engine.config)) return true;
  if (_configPromise) return _configPromise;

  _configPromise = hydrateFromIdb().finally(function () {
    _configPromise = null;
  });
  return _configPromise;
}

async function applyConfigMessage(data) {
  await _engineReady;
  L.log('applyConfigMessage() — persisting payload before fresh loadConfig()');
  // IMPORTANT: do NOT just assign _engine.config = data.config directly.
  // Scramjet's own loadConfig() does two things: (1) sets this.config, and
  // (2) calls a module-level global sync — (0,c.Nk)(this.config) — that its
  // OWN deep internals (the handleFetch/"m" function that actually performs
  // the proxied fetch) read from directly via a separate global ($W), NOT
  // via this.config. Setting this.config by hand skips that global sync
  // entirely, so this.config looks "ready" to our own checks and to
  // route()/the outer fetch() guard, but the deep internals still crash
  // reading undefined.$W.prefix.
  //
  // The browser side normally writes the config before posting this message,
  // but stale profile state can violate that ordering. Writing the payload
  // here makes recovery deterministic without bypassing loadConfig().
  if (data && configReady(data.config)) {
    await persistConfigToIdb(data.config);
  }
  _engine.config = undefined;
  _hydrated = false;
  await ensureConfig();
  NEXUS_VERBOSE_LOGS = !!(_engine.config && _engine.config.flags && _engine.config.flags.rewriterLogs);
}

function unwrapAppUrl(pathname, relativeBaseUrl) {
  // Detects recursively re-encoded application URLs, e.g.:
  //   /math/http%3A%2F%2Flocalhost%3A3000%2Fmath%2Fhttps%253A%252F%252Fgithub.com...
  // This happens if the engine ever resolves a relative URL against the
  // application's own origin instead of the real page origin, and re-encodes an
  // already-proxied URL as if it were a fresh absolute URL to wrap.
  // Peels off nested layers until it reaches the real destination URL.
  if (pathname.indexOf(_pref) !== 0) return null;
  var decoded;
  try {
    decoded = decodeApplicationPath(pathname);
  } catch (e) {
    return null;
  }
  var current = decoded;
  for (var i = 0; i < 8; i++) {
    var inner;
    try {
      inner = new URL(current);
    } catch (e) {
      break;
    }
    if (inner.origin === self.location.origin && inner.pathname.indexOf(_pref) === 0) {
      try {
        current = decodeApplicationPath(inner.pathname);
      } catch (e) {
        break;
      }
    } else {
      break;
    }
  }
  // Some Emscripten/Love2D loaders request a bare asset name (for example,
  // `love.wasm`). If Scramjet wraps the already-proxied path, the nested
  // decode ends at that relative name. Resolve it against the real proxied
  // page/script URL rather than re-encoding the filename as another proxy
  // destination. Only use a decoded HTTP(S) page as the base, and never turn
  // a protocol-relative URL into a different origin here.
  if (current !== decoded && relativeBaseUrl && !/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(current)) {
    try {
      var relativeBase = new URL(relativeBaseUrl);
      if (/^https?:$/.test(relativeBase.protocol)) current = new URL(current, relativeBase.href).href;
    } catch (_) {}
  }
  return current !== decoded ? current : null;
}

var _requestBodyStreamsTransfer = null;
var _cloudMoonSessionGateways = new Map();

function decodedApplicationTarget(candidateUrl) {
  if (!candidateUrl) return null;
  try {
    var candidate = new URL(candidateUrl);
    if (candidate.origin !== self.location.origin || candidate.pathname.indexOf(_pref) !== 0) return null;
    return new URL(decodeApplicationPath(candidate.pathname));
  } catch (_) {
    return null;
  }
}

// A few module loaders (notably SvelteKit's client bootstrap) can hand the
// browser a bare module filename after Scramjet has rewritten the document.
// The browser then resolves it against Nexus itself and the request arrives
// as `/math/<hashed-module>.js` instead of the normal `/math/<encoded-origin>`
// form. Scramjet expects the latter and throws "Invalid URL" for the former.
// This is only a routing repair: the original target stays untouched and the
// repaired request still goes through the normal Scramjet/Bare path.
function relativeApplicationTarget(event, url) {
  if (!event || !url || url.origin !== self.location.origin || url.pathname.indexOf(_pref) !== 0) return null;

  var encodedPath = url.pathname.slice(_pref.length);
  var relativePath;
  try {
    relativePath = self.__nexusCodecDecode(encodedPath);
  } catch (_) {
    return null;
  }

  // Absolute encoded targets are already in the format Scramjet wants.
  if (!relativePath || /^(?:https?|wss?):\/\//i.test(relativePath)) return null;
  if (/^(?:data|blob|javascript):/i.test(relativePath)) return null;

  function resolveAgainst(baseTarget) {
    if (!baseTarget || !/^https?:$/.test(baseTarget.protocol)) return null;
    try {
      var resolved;
      // A bare filename is the form produced by the broken module-loader
      // path. Treat it as root-relative to the proxied document's origin.
      // Explicit ./, ../, and / paths retain normal URL resolution rules.
      if (/^(?:\.\.?(?:\/|$)|\/)/.test(relativePath)) {
        resolved = new URL(relativePath, baseTarget.href);
      } else {
        resolved = new URL('/' + relativePath, baseTarget.origin + '/');
      }
      if (url.search) resolved.search = url.search;
      return resolved;
    } catch (_) {
      return null;
    }
  }

  var bases = [];
  function addBase(candidate) {
    if (!candidate || !/^https?:$/.test(candidate.protocol)) return;
    var key = candidate.href;
    for (var i = 0; i < bases.length; i++) if (bases[i].href === key) return;
    bases.push(candidate);
  }

  // The request referrer is the cheapest and most precise source when the
  // browser includes it. Decode the live window clients as a fallback for
  // strict Referrer-Policy settings that omit it from module requests.
  addBase(decodedApplicationTarget(event.request && event.request.referrer));
  if (!bases.length) {
    // This function is async only at its call site; the current client list is
    // filled by the companion asynchronous repair below when needed.
    return { relativePath: relativePath, bases: bases };
  }
  var resolved = resolveAgainst(bases[0]);
  return resolved ? { target: resolved, relativePath: relativePath, base: bases[0] } : null;
}

async function repairRelativeApplicationRequest(event, url) {
  var initial = relativeApplicationTarget(event, url);
  if (!initial) return null;

  var target = initial.target || null;
  var base = initial.base || null;
  if (!target) {
    try {
      var clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (var i = 0; i < clients.length; i++) {
        var candidate = decodedApplicationTarget(clients[i].url);
        if (!candidate) continue;
        var resolved = (function (baseTarget) {
          try {
            var value = /^(?:\.\.?(?:\/|$)|\/)/.test(initial.relativePath)
              ? new URL(initial.relativePath, baseTarget.href)
              : new URL('/' + initial.relativePath, baseTarget.origin + '/');
            if (url.search) value.search = url.search;
            return value;
          } catch (_) { return null; }
        })(candidate);
        if (resolved) {
          target = resolved;
          base = candidate;
          break;
        }
      }
    } catch (_) {}
  }
  if (!target) return null;

  var fixedUrl = encodeApplicationUrl(target.href, event.request.referrer);
  try {
    var fixedRequest = new Request(fixedUrl, event.request);
    var fixedEvent = new FetchEvent('fetch', { request: fixedRequest });
    postWorkspaceEvent({
      type: 'nexus-diagnostic',
      source: 'Service worker',
      event: 'application-relative-url-repaired',
      level: 'success',
      details: {
        from: url.pathname + url.search,
        to: fixedUrl,
        target: target.href,
        base: base ? base.href : null,
        relativePath: initial.relativePath,
      },
    }, event.clientId || event.resultingClientId);
    L.log('repaired relative application request', url.pathname, '->', fixedUrl);
    return { event: fixedEvent, url: new URL(fixedUrl) };
  } catch (error) {
    L.warn('could not repair relative application request', {
      path: url.pathname,
      message: error && error.message ? error.message : String(error),
    });
    return null;
  }
}

function isCloudMoonSessionHost(target) {
  if (!target || !/^https?:$/.test(target.protocol) || target.port !== '8000') return false;
  // CloudMoon session services use a UUID as a private, single-label Koyeb
  // hostname. Do not redirect arbitrary private hosts or ordinary :8000 apps.
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(target.hostname);
}

function cloudMoonGatewayFromTarget(target) {
  if (!target || target.protocol !== 'https:') return '';
  var hostname = target.hostname.toLowerCase();
  if (hostname !== 'full-tonia-stuff41-55631f20.koyeb.app') return '';
  return target.origin;
}

function rerouteCloudMoonSessionRequest(event, requestUrl) {
  if (requestUrl.pathname.indexOf(_pref) !== 0) return null;
  var target = decodedApplicationTarget(requestUrl.href);
  if (!isCloudMoonSessionHost(target)) return null;

  var gateway = '';
  var referrerTarget = decodedApplicationTarget(event.request.referrer);
  if (referrerTarget) gateway = cloudMoonGatewayFromTarget(referrerTarget);
  if (gateway) _cloudMoonSessionGateways.set(target.host, gateway);
  else gateway = _cloudMoonSessionGateways.get(target.host) || '';
  if (!gateway) return null;

  var gatewayUrl = new URL('/proxy/' + encodeURIComponent(target.href), gateway);
  gatewayUrl.searchParams.set('_cm_mode', 'app');
  var wrappedUrl = encodeApplicationUrl(gatewayUrl.href, requestUrl.href);
  try {
    var request = new Request(wrappedUrl, event.request);
    postWorkspaceEvent({
      type: 'nexus-diagnostic', source: 'Service worker', event: 'cloudmoon-session-reroute', level: 'info',
      details: { sessionHost: target.host, gateway: gateway, destination: event.request.destination || '' },
    }, event.clientId || event.resultingClientId);
    return { event: new FetchEvent('fetch', { request: request }), url: new URL(wrappedUrl) };
  } catch (error) {
    L.err('failed to reroute CloudMoon session request', target.host, error);
    return null;
  }
}

function requestBodyStreamsTransfer() {
  if (_requestBodyStreamsTransfer !== null) return _requestBodyStreamsTransfer;
  if (typeof MessageChannel === 'undefined' || typeof ReadableStream === 'undefined') {
    _requestBodyStreamsTransfer = false;
    return _requestBodyStreamsTransfer;
  }
  try {
    var channel = new MessageChannel();
    var stream = new ReadableStream();
    channel.port1.postMessage(stream, [stream]);
    channel.port1.close();
    channel.port2.close();
    _requestBodyStreamsTransfer = true;
  } catch (_) {
    _requestBodyStreamsTransfer = false;
  }
  return _requestBodyStreamsTransfer;
}

async function preserveRequestBody(event) {
  var request = event.request;
  var method = String(request.method || 'GET').toUpperCase();
  var transferable = requestBodyStreamsTransfer();
  if (!request.body || method === 'GET' || method === 'HEAD' || transferable) return event;
  try {
    // Firefox and some embedded browsers cannot transfer a ReadableStream
    // through MessagePort. Convert only in that case so POST bodies arrive at
    // the configured Wisp/HTTP transport as transferable bytes.
    var bytes = await new Response(request.body).arrayBuffer();
    var rebuilt = new Request(request, { body: bytes, duplex: 'half' });
    return new FetchEvent('fetch', { request: rebuilt });
  } catch (error) {
    L.err('failed to preserve request body; continuing with original request', {
      method,
      message: error && error.message ? error.message : String(error)
    });
    return event;
  }
}

// Scramjet reconstructs the browser-facing Response after rewriting or
// streaming an upstream response. Fetch has already decoded compressed bytes
// by this point, and rewritten text no longer has the upstream byte length.
// Leaving those transport headers in place makes some browsers treat valid
// JSON/JS as truncated and can make MSE/MP4 loaders reuse an incomplete
// response. Remove only headers that are invalid after reconstruction; keep
// Content-Range, Accept-Ranges, status 206, and every other media header
// untouched so range-based video playback keeps working.
function repairReconstructedResponse(response) {
  if (!response || !response.headers || typeof Response === 'undefined') return response;
  var headers = new Headers(response.headers);
  var contentType = String(headers.get('content-type') || '').toLowerCase();
  // Firefox rejects redirected responses passed to respondWith() for some
  // request modes. Rebuild even binary responses, whose headers need no repair.
  var changed = response.redirected === true;

  if (headers.has('content-encoding')) {
    headers.delete('content-encoding');
    headers.delete('content-length');
    headers.delete('etag');
    changed = true;
  }

  // Scramjet may rewrite HTML, JavaScript, JSON, CSS, XML, or SVG bodies.
  // Their original byte length/validator cannot describe the rewritten body.
  if (/^(text\/|application\/(?:javascript|x-javascript|json|[^;]+\+json|xml|[^;]+\+xml))/.test(contentType)) {
    if (headers.has('content-length')) {
      headers.delete('content-length');
      changed = true;
    }
    if (headers.has('etag')) {
      headers.delete('etag');
      changed = true;
    }
  }

  if (!changed) return response;
  try {
    var repaired = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: headers,
    });
    // Keep the Scramjet metadata used by diagnostics and redirect handling.
    if ('rawHeaders' in response) repaired.rawHeaders = response.rawHeaders;
    if ('rawResponse' in response) repaired.rawResponse = response.rawResponse;
    if ('finalURL' in response) repaired.finalURL = response.finalURL;
    return repaired;
  } catch (error) {
    L.warn('could not repair reconstructed response headers; preserving original response', {
      message: error && error.message ? error.message : String(error),
      contentType: contentType,
      status: response.status,
    });
    return response;
  }
}

// A browser-created cross-origin iframe navigation can have an empty clientId
// even though its Request.referrer points at the proxied parent page. Scramjet
// then cannot infer the upstream Referer from its WindowClient. Use only the
// browser-supplied referrer; never invent one for direct/no-referrer requests.
function proxiedIframeReferrer(request) {
  if (!request || request.destination !== 'iframe' || !request.referrer) return '';
  try {
    var referrer = new URL(request.referrer);
    if (referrer.origin !== self.location.origin || referrer.pathname.indexOf(_pref) !== 0) return '';
    var upstream = new URL(decodeApplicationPath(referrer.pathname));
    if (!/^https?:$/.test(upstream.protocol) || upstream.origin === self.location.origin) return '';
    return upstream.href;
  } catch (_) { return ''; }
}

function routeApplicationRequest(event, url) {
  var applicationRequest = url.origin === self.location.origin && url.pathname.indexOf(_pref) === 0;
  if (applicationRequest && configReady(_engine.config) && _engine.config.prefix !== _pref) {
    var previousPrefix = _engine.config.prefix;
    // loadConfig() gives Scramjet's internal configuration and this.config
    // the SAME object. Mutate that object rather than replacing it, so URL
    // decoding, rewriting and route() all see the repaired prefix. Keep the
    // repair local to this worker: old tabs may still use another build's
    // route while sharing the same IndexedDB configuration record.
    _engine.config.prefix = _pref;
    postWorkspaceEvent({
      type: 'nexus-diagnostic', source: 'Service worker', event: 'proxy-prefix-recovered', level: 'warn',
      details: { previousPrefix: previousPrefix, prefix: _pref, worker: self.location.href,
        scope: self.registration.scope },
    }, event.clientId || event.resultingClientId);
  }
  var routed = _engine.route(event);
  if (applicationRequest && !routed) {
    // A proxy URL is never a static application asset. Fetching it from the
    // hosting service disguises an engine routing failure as a site's 404.
    throw new Error('Application engine rejected the current proxy route');
  }
  return routed;
}

async function handleRequest(event) {
  var url;
  try {
    url = new URL(event.request.url);
  } catch (e) {
    return fetch(event.request);
  }

  // Internal Nexus assets are requested from the embed while a proxied page
  // is active. The normal leaked-navigation recovery below must not reinterpret
  // these paths as resources belonging to the current target (for example,
  // /math/https%3A%2F%2Fexample.com%2Fplusjakartasans-obf-mappings.json).
  // The marker is added only by Nexus itself, and the service worker fetches
  // the marked request from the network without applying the proxy prefix.
  if (url.origin === self.location.origin && url.searchParams.get('nexusasset') === '1') {
    L.log('internal Nexus asset passthrough', url.pathname);
    return fetch(event.request);
  }

  // Accept links produced by an older build and move them to the current
  // route. This prevents stale tabs/bookmarks from becoming a 404 after the
  // route name changes.
  if (url.origin === self.location.origin && url.pathname.indexOf(_legacyPref) === 0) {
    try {
      var legacyTarget = decodeURIComponent(url.pathname.slice(_legacyPref.length));
      var legacyDestination = encodeApplicationUrl(legacyTarget) + url.search;
      return Response.redirect(legacyDestination, 302);
    } catch (_) {}
  }

  // Same-origin request that ISN'T under our application prefix, but originated
  // from a page we ARE rendering: this is the classic "leaked native
  // navigation" bug. Native browser mechanisms — form submissions,
  // target="_top" links resolved by the browser's own C++ internals,
  // window.open, etc. — read the DOM's underlying attribute value
  // directly, bypassing every JS-level Object.defineProperty trap
  // Scramjet installs. A relative action/href that was never rewritten
  // then resolves against OUR real origin instead of the site being
  // proxied, landing here with no prefix at all.
  //
  // Recovery: decode a known-good "current page" URL back to the real
  // page origin, splice the leaked path+query onto it, and redirect into
  // the correctly prefixed application URL.
  //
  // decodeIfPrefixed() includes a critical guard: if decoding a candidate
  // "current page" URL yields a real origin that is STILL our own origin,
  // we refuse to use it. Without this guard, if the referrer itself is
  // already corrupted (e.g. left over from an earlier failed navigation in
  // the same session), we would faithfully "recover" into a URL that
  // points right back at ourselves, wrapping it again and producing
  // exactly the kind of self-referencing loop this fix exists to prevent.
  if (url.origin === self.location.origin && url.pathname.indexOf(_pref) !== 0) {
    L.warn('possible leaked native navigation detected (same-origin, unprefixed)', url.pathname);
    function decodeIfPrefixed(candidateUrl) {
      if (!candidateUrl) return null;
      var u;
      try { u = new URL(candidateUrl); } catch (e) { return null; }
      if (u.origin !== self.location.origin) return null;
      if (u.pathname.indexOf(_pref) !== 0) return null;
      try {
        var decoded = decodeApplicationPath(u.pathname);
        var realOrigin = new URL(decoded).origin;
        if (realOrigin === self.location.origin) return null; // still self-referencing — reject
        return decoded;
      } catch (e) {
        return null;
      }
    }

    var realPageUrl = null;

    // Primary source: the Referer header on this exact request.
    realPageUrl = decodeIfPrefixed(event.request.referrer);

    // Recover only against the initiating frame. Choosing the first unrelated
    // open proxy client can route YouTube resources to another site's origin.
    if (!realPageUrl) {
      try {
        // resultingClientId belongs to the document this response will
        // create. Looking it up before responding can wait for that same
        // navigation to finish and deadlock a first iframe load.
        var sourceId = event.clientId;
        if (sourceId) {
          var sourceClient = await self.clients.get(sourceId);
          if (sourceClient) realPageUrl = decodeIfPrefixed(sourceClient.url);
        }
      } catch (e) {}
    }

    if (realPageUrl) {
      try {
        var realOrigin2 = new URL(realPageUrl).origin;
        var recovered = realOrigin2 + url.pathname + url.search;
        var redirectTo = encodeApplicationUrl(recovered, event.request.referrer);
        L.log('leaked-navigation recovered, redirecting', { from: url.pathname, to: redirectTo });
        return Response.redirect(redirectTo, 302);
      } catch (e) {
        L.err('leaked-navigation recovery threw while building redirect', e);
        // Fall through to normal handling below
      }
    } else {
      L.warn('leaked-navigation could not be recovered — no usable referrer or window client found, falling through');
    }
    // If we get here, we couldn't safely recover — fall through and let
    // this request be handled normally (will most likely 404 cleanly,
    // which is safe; it will NOT create a redirect loop).
  }

  // Repair an unencoded module/resource path before Scramjet tries to parse
  // it. This is intentionally before recursive-wrapper repair so normal
  // absolute-target URLs remain the single source of truth for the engine.
  if (url.pathname.indexOf(_pref) === 0) {
    var relativeRepair = await repairRelativeApplicationRequest(event, url);
    if (relativeRepair) {
      event = relativeRepair.event;
      url = relativeRepair.url;
    }
  }

  // Fix recursively-wrapped application URLs before routing through the engine.
  // We rebuild a real FetchEvent (spec-constructable) pointed at the
  // corrected single-encoded URL, and pass THAT into the exact same
  // _engine.route()/_engine.fetch() calls used below — same interface,
  // same behavior, just a corrected URL.
  if (url.pathname.indexOf(_pref) === 0) {
    var unwrapBase = null;
    var realUrl = unwrapAppUrl(url.pathname);
    if (realUrl) {
      // Ordinary encoded destinations need no client lookup. Only a nested
      // relative resource needs the initiating document's URL as its base.
      if (!/^[a-z][a-z\d+.-]*:/i.test(realUrl)) {
        unwrapBase = decodedApplicationTarget(event.request && event.request.referrer);
        if (!unwrapBase && event.clientId) {
          try {
            var sourceClient = await self.clients.get(event.clientId);
            unwrapBase = decodedApplicationTarget(sourceClient && sourceClient.url);
          } catch (_) {}
        }
        realUrl = unwrapAppUrl(url.pathname, unwrapBase && unwrapBase.href);
      }
      var fixedUrl = encodeApplicationUrl(realUrl, url.href);
      L.warn('recursively-wrapped application URL detected, unwrapping', {
        from: url.pathname,
        to: fixedUrl,
        base: unwrapBase ? unwrapBase.href : null,
        method: event.request.method,
        hasBody: !!event.request.body,
        bodyType: event.request.body?.constructor?.name || null
      });
      try {
        // Clone the original Request as the init object so its body stream,
        // headers, credentials, and redirect metadata all survive the URL
        // repair. Rebuilding from only method+headers silently emptied POSTs.
        var fixedRequest = new Request(fixedUrl, event.request);
        event = new FetchEvent('fetch', { request: fixedRequest });
        url = new URL(fixedUrl);
      } catch (e) {
        L.err('failed to rebuild FetchEvent for unwrapped URL, continuing with original', e);
        // FetchEvent construction failed — fall through and let the
        // request continue with its original (wrapped) URL rather than
        // crashing; the application engine will likely 404 it cleanly.
      }
    }
  }

  // CloudMoon's app player emits a temporary UUID hostname on port 8000 for
  // the selected session. That hostname belongs to the CloudMoon deployment's
  // private runtime and cannot be fetched as a generic public Bare/bridge
  // target. Route only those UUID-session requests back through the exact
  // CloudMoon Koyeb origin that launched them. Normal CloudMoon pages and API
  // calls continue through Nexus unchanged.
  var cloudMoonReroute = rerouteCloudMoonSessionRequest(event, url);
  if (cloudMoonReroute) {
    event = cloudMoonReroute.event;
    url = cloudMoonReroute.url;
  }

  event = await preserveRequestBody(event);

  var ready = await ensureConfig();
  if (!ready || !configReady(_engine.config)) {
    L.warn('config not ready for request', url.pathname);
    if (url.pathname.indexOf(_pref) === 0) {
      return new Response('Application engine not ready', { status: 503, statusText: 'Service Unavailable' });
    }
    try {
      return await fetch(event.request);
    } catch (e) {
      return new Response('Network error', { status: 502 });
    }
  }

  try {
    if (url.origin === self.location.origin && url.pathname.indexOf(_pref) === 0) {
      var krillionDestination = null;
      try { krillionDestination = new URL(unwrapAppUrl(url.pathname)); } catch (_) {}
      if (krillionDestination && /(^|\.)krillion\.io$/i.test(krillionDestination.hostname)) {
        try { await setKrillionLowPowerCookie(krillionDestination.origin + '/'); }
        catch (error) { L.warn('Krillion low-power cookie enforcement failed', error); }
      }
    }
    if (routeApplicationRequest(event, url)) {
      var referrer = proxiedIframeReferrer(event.request);
      var targetUrl = '';
      if (referrer && event.request.method === 'GET') {
        try { targetUrl = new URL(decodeApplicationPath(url.pathname)).href; } catch (_) {}
        if (targetUrl) pendingIframeReferrers.set(targetUrl, referrer);
      }
      try {
        var upstreamResponse = await _engine.fetch(event);
        if (upstreamResponse.status >= 400) postWorkspaceEvent({
          type: 'nexus-diagnostic', source: 'Service worker', event: 'proxy-engine-http-error', level: 'error',
          details: { url: event.request.url, status: upstreamResponse.status, routeMatched: true,
            worker: self.location.href, scope: self.registration.scope, prefix: _engine.config.prefix,
            server: upstreamResponse.headers.get('server'), contentType: upstreamResponse.headers.get('content-type') },
        }, event.clientId || event.resultingClientId);
        return repairReconstructedResponse(upstreamResponse);
      } finally {
        if (targetUrl) pendingIframeReferrers.delete(targetUrl);
      }
    }
  } catch (e) {
    L.err('_engine.fetch() threw', url.pathname, e);
    if (url.pathname.indexOf(_pref) === 0) {
      return new Response('Request failed', { status: 502 });
    }
  }

  try {
    return await fetch(event.request);
  } catch (e) {
    return new Response('Network error', { status: 502 });
  }
}

function loadScramjetWasmScript(request) {
  var url = new URL(request.url);
  if (!url.searchParams.get('build')) return createScramjetWasmScript(request);
  var key = 'wasm:' + url.href;
  if (request.cache === 'reload' || request.cache === 'no-store') nexusEngineAssets.delete(key);
  return cachedEngineAsset(key, function () { return createScramjetWasmScript(request); });
}

function isNexusTransportRequest(url) {
  // This is only the configured Nexus gateway, not a direct destination-site
  // fetch. Let native HTTP carry its long-lived response instead of pinning
  // this rewriting worker with a second respondWith() stream.
  try {
    return ['bareurl', 'bridgeurl', 'ssebridgeurl', 'pollbridgeurl', 'ssereplacementurl'].some(function (key) {
      var endpoint = new URL(_CONFIG[key]);
      return url.origin === endpoint.origin &&
        (url.pathname.indexOf(endpoint.pathname) === 0 || url.pathname.indexOf('/api/nexus-secure/') === 0);
    });
  } catch (_) { return false; }
}

async function createScramjetWasmScript(request) {
  // Scramjet imports files.wasm as a script to seed self.WASM before loading
  // its runtime. The actual asset is binary, so script requests need the same
  // JavaScript envelope that Scramjet's own fetch handler normally produces.
  var response = await fetch(request);
  if (!response.ok) return new Response('throw new Error("Nexus rewriter WASM failed to load");', {
    status: response.status, headers: { 'content-type': 'application/javascript' }
  });
  var bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length < 4 || bytes[0] !== 0 || bytes[1] !== 97 || bytes[2] !== 115 || bytes[3] !== 109) {
    return new Response('throw new Error("Nexus rewriter asset is not a WASM binary");', {
      status: 502, headers: { 'content-type': 'application/javascript' }
    });
  }
  var chunks = [];
  for (var offset = 0; offset < bytes.length; offset += 8192) {
    chunks.push(String.fromCharCode.apply(null, bytes.subarray(offset, offset + 8192)));
  }
  return new Response('self.WASM = ' + JSON.stringify(btoa(chunks.join(''))) + ';', {
    headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' }
  });
}

var nexusLoadSequence = 0;
function sendLoadingProgress(event, requestId, phase, startedAt) {
  // Only the initiating client gets progress. Never broadcast one tab's
  // requests into another tab, or wait for a not-yet-created navigation client.
  if (!event.clientId) return;
  self.clients.get(event.clientId).then(function (client) {
    if (client) client.postMessage({ type: 'nexus-load-progress', requestId: requestId,
      phase: phase, startedAt: startedAt });
  }).catch(function () {});
}

self.addEventListener('fetch', function (event) {
  // A top-level navigation has destination "document"; iframe navigations
  // have destination "iframe" (or "frame"). Do not gate asset fetches.
  if (event.request.mode === 'navigate' && event.request.destination === 'document' &&
      new URL(event.request.url).pathname !== '/access-denied.html' &&
      !/twitterbot/i.test(event.request.headers.get('user-agent') || '')) {
    event.respondWith(new Response('<!doctype html><meta charset="utf-8"><title>Access denied</title><p>Access denied</p>', {
      status: 403,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
    }));
    return;
  }
  try {
    var url = new URL(event.request.url);
    if (isNexusTransportRequest(url)) return;
    if (isAppShellRequest(event.request, url)) {
      if (url.pathname === '/q9vx/sj.wasm.wasm') {
        if (event.request.destination === 'script') {
          event.respondWith(loadScramjetWasmScript(event.request).catch(function (error) {
            L.err('worker WASM bootstrap failed', error);
            return new Response('throw new Error("Nexus worker WASM bootstrap failed");', {
              status: 502, headers: { 'content-type': 'application/javascript' }
            });
          }));
        }
        // Normal Fetch/WebAssembly loaders still receive the original binary.
        return;
      }
      // Let the browser load the workspace/embed document normally. Routing
      // a same-origin navigation back through fetch(event.request) can fail
      // in privacy-restricted profiles and turn a valid /embed.html load
      // into a synthetic 502 before the app has even started. Scramjet still
      // owns every /math/ request below; only the static shell navigation is
      // intentionally left to the browser.
      if (event.request.mode === 'navigate') return;
      if (url.pathname === '/q9vx/sj.all.js') {
        event.respondWith(loadScramjetBundle(event.request, url).catch(function (error) {
          L.warn('engine bundle fetch failed; revalidating once', error);
          return loadScramjetBundle(new Request(event.request, { cache: 'reload' }), url);
        }));
        return;
      }
      event.respondWith(
        fetch(event.request).catch(function (firstError) {
          // A profile can briefly have a stale or interrupted app-shell
          // connection while the service worker is taking control. Retry
          // once with a revalidation request before exposing a synthetic 502.
          L.warn('app-shell fetch failed; retrying once', url.pathname, firstError);
          return fetch(event.request.url, {
            cache: 'reload',
            credentials: 'same-origin',
            redirect: 'follow'
          });
        }).then(function (res) {
          // Firefox refuses to let a service worker respondWith() a
          // navigation/document fetch event using a Response whose
          // `redirected` flag is true (e.g. because the underlying fetch()
          // auto-followed an upstream redirect, like a dev-server "clean
          // URL" redirect stripping .html). It throws "A ServiceWorker
          // intercepted the request and encountered an unexpected error"
          // instead of just using it. Chrome doesn't care, which is why
          // this only showed up on Firefox. Fix: rebuild a fresh, non-
          // redirected Response with the same body/status/headers before
          // handing it to respondWith().
          if (res.redirected) {
            L.warn('app-shell request was redirected upstream, rewrapping response to satisfy Firefox', url.pathname, '->', res.url);
            return res.body
              ? new Response(res.body, res)
              : res.clone();
          }
          if (url.pathname === '/q9vx/sj.all.js') {
            return quietScramjetRetryWarnings(res, url);
          }
          return res;
        }).catch(function (e) {
          L.err('app-shell passthrough fetch failed', url.pathname, e);
          return new Response('Network error', { status: 502 });
        })
      );
      return;
    }
  } catch (e) {}
  var tracked = false;
  var trackedUrl = '';
  try {
    var requestUrl = new URL(event.request.url);
    tracked = requestUrl.pathname.indexOf(_pref) === 0;
    trackedUrl = tracked ? (unwrapAppUrl(requestUrl.pathname) || requestUrl.href) : requestUrl.href;
  } catch (_) {}
  var startedAt = Date.now();
  var loadRequestId = self.registration.scope + ':' + startedAt + ':' + (++nexusLoadSequence);
  if (tracked) sendLoadingProgress(event, loadRequestId, 'start', startedAt);
  event.respondWith(handleRequest(event).then(function (response) {
    if (tracked) sendLoadingProgress(event, loadRequestId, 'response', startedAt);
    if (tracked) postWorkspaceEvent({
      type: 'nexus-diagnostic', source: 'Service worker', event: 'request-complete',
      level: response.status >= 400 ? 'error' : 'info',
      details: { url: trackedUrl, method: event.request.method, status: response.status, latency: Date.now() - startedAt,
        worker: self.location.href, scope: self.registration.scope, prefix: _pref,
        enginePrefix: _engine && _engine.config ? _engine.config.prefix : null,
        responseUrl: response.url || null, contentType: response.headers.get('content-type'),
        server: response.status >= 400 ? response.headers.get('server') : null },
    }, event.clientId || event.resultingClientId);
    return repairReconstructedResponse(response);
  }).catch(function (error) {
    if (tracked) sendLoadingProgress(event, loadRequestId, 'failed', startedAt);
    if (tracked) postWorkspaceEvent({
      type: 'nexus-diagnostic', source: 'Service worker', event: 'request-failed', level: 'error',
      details: { url: trackedUrl, method: event.request.method, message: error && error.message ? error.message : String(error), latency: Date.now() - startedAt },
    }, event.clientId || event.resultingClientId);
    L.err('request failed', {
      url: trackedUrl || event.request.url,
      method: event.request.method,
      destination: event.request.destination,
      message: error && error.message ? error.message : String(error),
    });
    // A rejected respondWith promise gives Firefox only an empty URL and can
    // trigger opaque retry loops. Return a concrete, non-cacheable failure.
    return new Response('Nexus could not load this resource', {
      status: 502, headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' },
    });
  }));
});

var playgroundData;
self.addEventListener('message', function (msg) {
  var data = msg.data;
  if (!data) return;
  if (data.type === 'playgroundData') {
    playgroundData = data;
  }
  if (data.type === 'nexus-clear-site-data') {
    var clearPromise = clearCookiesForSite(data.siteUrl).then(function (result) {
      return { type: 'nexus-clear-site-data-result', id: data.id || '', ok: true, result: result };
    }).catch(function (error) {
      return {
        type: 'nexus-clear-site-data-result', id: data.id || '', ok: false,
        error: error && error.message ? error.message : String(error),
      };
    });
    if (typeof msg.waitUntil === 'function') {
      try { msg.waitUntil(clearPromise); } catch (_) {}
    }
    clearPromise.then(function (reply) {
      var port = msg.ports && msg.ports[0];
      if (port) {
        try { port.postMessage(reply); return; } catch (_) {}
      }
      if (msg.source) {
        try { msg.source.postMessage(reply); } catch (_) {}
      }
    });
    return;
  }
  if (data.type === 'nexus-seed-aether-preferences') {
    var seedPromise = setAetherPreferencesCookie(data.siteUrl, data.cookie).then(function (result) {
      return { type: 'nexus-seed-aether-preferences-result', id: data.id || '', ok: true, result: result };
    }).catch(function (error) {
      return {
        type: 'nexus-seed-aether-preferences-result', id: data.id || '', ok: false,
        error: error && error.message ? error.message : String(error),
      };
    });
    if (typeof msg.waitUntil === 'function') {
      try { msg.waitUntil(seedPromise); } catch (_) {}
    }
    seedPromise.then(function (reply) {
      var port = msg.ports && msg.ports[0];
      if (port) {
        try { port.postMessage(reply); return; } catch (_) {}
      }
      if (msg.source) {
        try { msg.source.postMessage(reply); } catch (_) {}
      }
    });
    return;
  }
  if (data.type === 'nexus-seed-krillion-low-power') {
    var krillionPromise = setKrillionLowPowerCookie(data.siteUrl).then(function (result) {
      return { type: 'nexus-seed-krillion-low-power-result', id: data.id || '', ok: true, result: result };
    }).catch(function (error) {
      return { type: 'nexus-seed-krillion-low-power-result', id: data.id || '', ok: false,
        error: error && error.message ? error.message : String(error) };
    });
    if (typeof msg.waitUntil === 'function') { try { msg.waitUntil(krillionPromise); } catch (_) {} }
    krillionPromise.then(function (reply) {
      var port = msg.ports && msg.ports[0];
      if (port) { try { port.postMessage(reply); return; } catch (_) {} }
      if (msg.source) { try { msg.source.postMessage(reply); } catch (_) {} }
    });
    return;
  }
  if (data.scramjet$type === 'loadConfig') {
    _configMessageGeneration++;
    L.log('received loadConfig postMessage from a client', {
      sourceId: msg.source && msg.source.id ? msg.source.id : null,
      sourceUrl: msg.source && msg.source.url ? msg.source.url : null,
      hasController: !!(msg.source && msg.source.id),
    });
    var p = applyConfigMessage(data);
    if (typeof msg.waitUntil === 'function') {
      try {
        msg.waitUntil(p);
      } catch (e) {}
    }
    // Reply once config is actually applied, so the page can wait for a
    // real confirmation instead of racing a fire-and-forget postMessage.
    // This closes the race that caused "Cannot read properties of
    // undefined (reading 'prefix')" when a navigation fired before the
    // SW had finished processing the config message.
    p.then(function () {
      var ready = configReady(_engine.config);
      L.log('replying configAck', {
        ready: ready,
        sourceId: msg.source && msg.source.id ? msg.source.id : null,
        sourceUrl: msg.source && msg.source.url ? msg.source.url : null,
      });
      if (msg.source) {
        try {
          msg.source.postMessage({ nexus$type: 'configAck', ready: ready });
        } catch (e) {}
      }
    }).catch(function (error) {
      L.err('loadConfig apply failed before configAck', {
        sourceId: msg.source && msg.source.id ? msg.source.id : null,
        message: error && error.message ? error.message : String(error),
      });
    });
  }
});

function restoreYouTubeRequestContext(e) {
  // This must run in the worker's real request event, before BareMux fetch.
  // Patching the browser-served bundle does not affect importScripts here.
  var page = decodedApplicationTarget(e.client && e.client.url);
  if (!page || !/^https?:$/.test(page.protocol) ||
      !(page.hostname === 'youtube.com' || page.hostname.endsWith('.youtube.com'))) return;
  var target;
  try { target = new URL(String(e.url)); } catch (_) { return; }
  // Scramjet's YouTube exception is based on the initiating page, not the
  // destination. It also skips context translation for the player's Google
  // verification requests. Those must receive the same page context as media.
  var verificationApi = target.hostname === 'jnn-pa.googleapis.com' ||
    target.hostname === 'deviceintegritytokens-pa.googleapis.com';
  var verificationScript = target.hostname === 'www.google.com' && target.pathname.indexOf('/js/bg/') === 0;
  if (!(target.hostname === 'youtube.com' || target.hostname.endsWith('.youtube.com') ||
        target.hostname === 'googlevideo.com' || target.hostname.endsWith('.googlevideo.com') ||
        verificationApi || verificationScript)) return;
  // Preserve signed URLs, cookies, attestation values and body bytes. Only
  // translate browser-facing context using this exact initiating client.
  var headers = new Headers(e.requestHeaders || {});
  page.hash = '';
  headers.set('Referer', page.href);
  headers.set('Origin', page.origin);
  e.requestHeaders = Object.fromEntries(headers.entries());
  if (verificationApi || verificationScript) postWorkspaceEvent({
    type: 'nexus-diagnostic', source: 'YouTube compatibility', event: 'youtube.verification.context', level: 'info',
    details: { host: target.hostname, kind: verificationApi ? 'api' : 'script', translated: true },
  });
}

function handleEngineRequest(e) {
  restoreYouTubeRequestContext(e);
  if (_engine.config && _engine.config.adblockEnabled && e.url && _isBlockedAdRequest(e.url.href)) {
    var blockedHeaders = { 'content-type': 'text/plain' };
    // A 204 response cannot have a body. Passing an empty string makes
    // Chromium throw and aborts the service-worker fetch handler.
    e.response = new Response(null, { status: 204, headers: blockedHeaders });
    e.response.rawHeaders = blockedHeaders;
    e.response.rawResponse = { body: null, headers: blockedHeaders, status: 204, statusText: 'No Content' };
    e.response.finalURL = e.url.toString();
    postWorkspaceEvent({
      type: 'nexus-adblocked', id: 'sw-ad-' + Date.now() + '-' + (++_diagnosticSequence),
      kind: 'network', url: e.url.toString(), count: 1, at: Date.now(),
    });
    return;
  }
  if (playgroundData && e.url.href.indexOf(playgroundData.origin) === 0) {
    var headers = {};
    var origin = playgroundData.origin;
    if (e.url.href === origin + '/') {
      headers['content-type'] = 'text/html';
      e.response = new Response(playgroundData.html, { headers: headers });
    } else if (e.url.href === origin + '/style.css') {
      headers['content-type'] = 'text/css';
      e.response = new Response(playgroundData.css, { headers: headers });
    } else if (e.url.href === origin + '/script.js') {
      headers['content-type'] = 'application/javascript';
      e.response = new Response(playgroundData.js, { headers: headers });
    } else {
      e.response = new Response('empty response', { headers: headers });
    }
    e.response.rawHeaders = headers;
    e.response.rawResponse = {
      body: e.response.body,
      headers: headers,
      status: e.response.status,
      statusText: e.response.statusText
    };
    e.response.finalURL = e.url.toString();
  }
}

// Hyperbeam can execute a rewritten child bundle in a fresh document realm
// before that realm has received Scramjet's normal Object.prototype helper.
// Its startup code then calls `$scramjet$setrealm` and aborts with a TypeError.
// Inject only into Hyperbeam HTML responses; ordinary proxied sites keep the
// upstream Scramjet initialization path unchanged.
function isHyperbeamUrl(value) {
  try {
    var hostname = new URL(String(value || '')).hostname.toLowerCase();
    return hostname === 'hyperbeam.com' || hostname.endsWith('.hyperbeam.com');
  } catch (_) {
    return false;
  }
}

function hyperbeamResponseTarget(event) {
  if (!event) return '';

  // Scramjet's HandleResponseEvent.url is the application-side wrapped URL
  // (for example /math/https%3A%2F%2F...); it is not necessarily the upstream
  // URL that produced the response. The raw Response carries the upstream
  // finalURL after Scramjet has followed any navigation redirect.
  var raw = event.rawResponse;
  var candidates = [
    raw && raw.finalURL,
    raw && raw.url,
    event.finalURL,
    event.url,
  ];
  for (var i = 0; i < candidates.length; i++) {
    var candidate = candidates[i];
    if (candidate && isHyperbeamUrl(candidate)) return String(candidate);
  }

  // Keep a fallback for browser/build variants that do not expose
  // rawResponse.finalURL. Decode only the known Scramjet prefix; do not
  // decode arbitrary same-origin URLs into a target by accident.
  try {
    var wrapped = new URL(String(event.url || ''));
    if (_engine && _engine.config && _engine.config.prefix &&
        wrapped.pathname.indexOf(_engine.config.prefix) === 0) {
      var encoded = wrapped.pathname.slice(_engine.config.prefix.length);
      var decoded = self.__nexusCodecDecode(encoded);
      if (isHyperbeamUrl(decoded)) return decoded;
    }
  } catch (_) {}
  return '';
}

function youtubeTimingBootstrap() {
  var perf = globalThis.performance;
  if (!perf || typeof perf.mark !== 'function' || perf.__nexusYouTubeTiming) return;
  var nativeMark = perf.mark;
  Object.defineProperty(perf, '__nexusYouTubeTiming', { value: true });
  perf.mark = function (name, options) {
    // Upstream server timestamps can precede this proxy document's time
    // origin. YouTube must not abort initial-data/render tasks for telemetry.
    // Preserve all other validation and never change the caller's options.
    if (typeof name === 'string' && /^mark_/.test(name) && options &&
        typeof options.startTime === 'number' && Number.isFinite(options.startTime) && options.startTime < 0) {
      options = Object.assign({}, options, { startTime: 0 });
    }
    return nativeMark.call(perf, name, options);
  };
}

function insertDocumentBootstrap(html, bootstrap) {
  // Executable markup before the doctype makes the browser ignore it and
  // enter quirks mode. Preserve the prolog and put compatibility code before
  // application scripts, inside the real head whenever one is present.
  var head = /<head\b[^>]*>/i.exec(html);
  if (head) {
    var headEnd = head.index + head[0].length;
    return html.slice(0, headEnd) + bootstrap + html.slice(headEnd);
  }
  var root = /<html\b[^>]*>/i.exec(html);
  if (root) {
    var rootEnd = root.index + root[0].length;
    return html.slice(0, rootEnd) + bootstrap + html.slice(rootEnd);
  }
  var prolog = /^(?:\uFEFF)?\s*(?:(?:<!--[^]*?-->|<!doctype\b[^>]*>)\s*)*/i.exec(html)[0];
  return prolog + bootstrap + html.slice(prolog.length);
}

function cloakPageMetadataHtml(html) {
  // Rewrite the response as well as the live DOM. Skip raw script/style text
  // and comments so HTML-looking strings inside application code stay intact.
  return html.replace(/<!--[\s\S]*?(?:-->|$)|<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>|<title\b[^>]*>[\s\S]*?<\/title\s*>|<meta\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi, function (tag) {
    if (/^<title\b/i.test(tag)) return '<title>somestuffv2</title>';
    if (!/^<meta\b/i.test(tag)) return tag;
    var attributes = {};
    tag.replace(/([^\s=<>\/'"]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g, function (_, name, doubleValue, singleValue, unquoted) {
      attributes[name.toLowerCase()] = doubleValue !== undefined ? doubleValue : singleValue !== undefined ? singleValue : unquoted;
      return _;
    });
    var key = String(attributes.name || attributes.property || '').toLowerCase();
    if (!/^(?:title|description|application-name|apple-mobile-web-app-title|og:(?:title|description|site_name|image:alt)|twitter:(?:title|description|image:alt))$/.test(key)) return tag;
    if (/\scontent\s*=/i.test(tag)) return tag.replace(/(\scontent\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s>]+)/i, '$1"somestuffv2"');
    return tag.replace(/\s*\/?\s*>$/, ' content="somestuffv2">');
  });
}

function nexusPageMetadataCloak() {
  var label = 'somestuffv2';
  var observer;
  function apply() {
    if (!document.head) return;
    // Disconnect while writing so our own changes cannot create a loop.
    if (observer) observer.disconnect();
    if (document.title !== label) document.title = label;
    var tags = document.head.querySelectorAll('meta[name], meta[property]');
    for (var i = 0; i < tags.length; i++) {
      var key = (tags[i].getAttribute('name') || tags[i].getAttribute('property') || '').toLowerCase();
      if (/^(?:title|description|application-name|apple-mobile-web-app-title|og:(?:title|description|site_name|image:alt)|twitter:(?:title|description|image:alt))$/.test(key)) {
        if (tags[i].getAttribute('content') !== label) tags[i].setAttribute('content', label);
      }
    }
    if (observer) observer.observe(document.head, { subtree: true, childList: true, characterData: true,
      attributes: true, attributeFilter: ['content', 'name', 'property'] });
  }
  observer = new MutationObserver(apply);
  if (document.head) apply();
  else document.addEventListener('DOMContentLoaded', apply, { once: true });
}

function installModulePreloadMarkerInPage(root) {
  try {
    root = root || globalThis;
    var linkCtor = root.HTMLLinkElement;
    var elementProto = root.Element && root.Element.prototype;
    var linkProto = linkCtor && linkCtor.prototype;
    if (!linkProto || !elementProto) return false;
    if (linkProto.__nexusModulePreloadMarkerInstalled) return true;

    var hrefDescriptor = Object.getOwnPropertyDescriptor(linkProto, 'href');
    var relDescriptor = Object.getOwnPropertyDescriptor(linkProto, 'rel');
    var nativeGetAttribute = elementProto.getAttribute;
    var nativeSetAttribute = linkProto.setAttribute || elementProto.setAttribute;

    function isLink(element) {
      try { return String(element && (element.localName || element.tagName) || '').toLowerCase() === 'link'; }
      catch (_) { return false; }
    }
    function isModulePreloadRel(value) {
      return /(?:^|\s)modulepreload(?:\s|$)/i.test(String(value || ''));
    }
    function readRel(link) {
      try { return relDescriptor && relDescriptor.get ? relDescriptor.get.call(link) : nativeGetAttribute.call(link, 'rel'); }
      catch (_) { return ''; }
    }
    function readHref(link) {
      try {
        var value = nativeGetAttribute.call(link, 'href');
        if (value !== null && value !== undefined) return String(value);
      } catch (_) {}
      try { return hrefDescriptor && hrefDescriptor.get ? String(hrefDescriptor.get.call(link) || '') : ''; }
      catch (_) { return ''; }
    }
    function withModuleMarker(value) {
      var href = String(value == null ? '' : value);
      if (!href || href.charAt(0) === '#' || /^(?:data|blob|javascript|mailto|about|file):/i.test(href)) return href;
      var hashIndex = href.indexOf('#');
      var base = hashIndex < 0 ? href : href.slice(0, hashIndex);
      var fragment = hashIndex < 0 ? '' : href.slice(hashIndex);
      if (/(?:^|[?&])type=module(?:&|$)/i.test(base)) return href;
      return base + (base.indexOf('?') < 0 ? '?' : '&') + 'type=module' + fragment;
    }
    function writeHref(link, value) {
      try {
        if (nativeSetAttribute) {
          nativeSetAttribute.call(link, 'href', value);
          return true;
        }
        if (hrefDescriptor && hrefDescriptor.set) {
          hrefDescriptor.set.call(link, value);
          return true;
        }
      } catch (_) {}
      return false;
    }
    function normalizeHref(link) {
      if (!isLink(link)) return false;
      var href = readHref(link);
      if (!href) return false;
      var marked = withModuleMarker(href);
      return marked !== href && writeHref(link, marked);
    }

    var installed = false;
    if (hrefDescriptor && hrefDescriptor.configurable && hrefDescriptor.get && hrefDescriptor.set) {
      try {
        Object.defineProperty(linkProto, 'href', {
          configurable: hrefDescriptor.configurable,
          enumerable: hrefDescriptor.enumerable,
          get: hrefDescriptor.get,
          set: function (value) {
            if (isLink(this) && isModulePreloadRel(readRel(this))) value = withModuleMarker(value);
            return hrefDescriptor.set.call(this, value);
          },
        });
        installed = true;
      } catch (_) {}
    }
    if (relDescriptor && relDescriptor.configurable && relDescriptor.get && relDescriptor.set) {
      try {
        Object.defineProperty(linkProto, 'rel', {
          configurable: relDescriptor.configurable,
          enumerable: relDescriptor.enumerable,
          get: relDescriptor.get,
          set: function (value) {
            if (isLink(this) && isModulePreloadRel(value)) normalizeHref(this);
            return relDescriptor.set.call(this, value);
          },
        });
        installed = true;
      } catch (_) {}
    }
    if (nativeSetAttribute) {
      try {
        linkProto.setAttribute = function (name, value) {
          var key = String(name || '').toLowerCase();
          if (isLink(this) && key === 'href' && isModulePreloadRel(readRel(this))) value = withModuleMarker(value);
          if (isLink(this) && key === 'rel' && isModulePreloadRel(value)) normalizeHref(this);
          return nativeSetAttribute.call(this, name, value);
        };
        installed = true;
      } catch (_) {}
    }
    if (installed) {
      try { Object.defineProperty(linkProto, '__nexusModulePreloadMarkerInstalled', { value: true, configurable: true }); }
      catch (_) { try { linkProto.__nexusModulePreloadMarkerInstalled = true; } catch (__) {} }
    }
    return installed;
  } catch (_) { return false; }
}

function installHyperbeamRealmBootstrap(event) {
  var targetUrl = hyperbeamResponseTarget(event);
  if (!event || typeof event.responseBody !== 'string') return;

  // A navigation response is normally marked document/iframe. Some browser
  // versions leave destination empty after a navigation redirect, so use the
  // rewritten response's content type as the second signal. The initializer
  // is harmless on ordinary proxied HTML and makes every fresh document safe
  // if its first script runs before Scramjet's normal realm hook.
  var responseHeaders = event.responseHeaders || {};
  var contentType = '';
  Object.keys(responseHeaders).some(function (name) {
    if (String(name).toLowerCase() !== 'content-type') return false;
    contentType = String(responseHeaders[name] || '');
    return true;
  });
  var documentResponse = event.destination === 'document' || event.destination === 'iframe';
  if (!documentResponse && !/text\/html/i.test(contentType)) return;

  var marker = 'data-nexus-hyperbeam-realm-bootstrap';
  if (event.responseBody.indexOf(marker) !== -1) return;

  var bootstrap = '<script ' + marker + '="1">(function(){try{var p=Object.prototype,k="$scramjet$setrealm",s=Symbol.for("scramjet realm pollutant");if(typeof p[k]!=="function"){Object.defineProperty(p,k,{value:function(r){try{Object.defineProperty(this,s,{value:r,writable:false,configurable:true,enumerable:false})}catch(_){ }return this},writable:true,configurable:true,enumerable:false})}}catch(_){}})();<\/script>';
  if (typeof self.__nexusInstallProxyUserAgent === 'function') {
    bootstrap += '<script data-nexus-proxy-user-agent="1">(' +
      self.__nexusInstallProxyUserAgent.toString() + ')(globalThis);<\/script>';
  }
  // Vite and similar loaders create additional modulepreload links from their
  // first JavaScript module. Install before the document parser reaches those
  // scripts, not later from contextInit, so their preloads share the import's
  // ?type=module URL and cannot create a second React dispatcher.
  var nonceMatch = /<script\b[^>]*\bnonce\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(event.responseBody);
  var nonceValue = nonceMatch ? (nonceMatch[1] !== undefined ? nonceMatch[1] : nonceMatch[2] !== undefined ? nonceMatch[2] : nonceMatch[3]) : '';
  var nonceAttribute = nonceValue ? ' nonce="' + String(nonceValue).replace(/&/g, '&amp;').replace(/"/g, '&quot;') + '"' : '';
  bootstrap += '<script' + nonceAttribute + ' data-nexus-module-preload-runtime="1">(' +
    installModulePreloadMarkerInPage.toString() + ')(globalThis);<\/script>';
  bootstrap += '<script data-nexus-metadata-cloak="1">(' + nexusPageMetadataCloak.toString() + ')();<\/script>';
  try {
    var upstream = String(event.rawResponse && event.rawResponse.finalURL || event.url || '');
    var parsed = new URL(upstream);
    if (parsed.origin === self.location.origin && parsed.pathname.indexOf(self.__nexusProxyPrefix) === 0) {
      upstream = self.__nexusCodecDecode(parsed.pathname.slice(self.__nexusProxyPrefix.length));
    }
    if (/(^|\.)youtube\.com$/i.test(new URL(upstream).hostname)) {
      bootstrap += '<script data-nexus-youtube-timing="1">(' + youtubeTimingBootstrap.toString() + ')();<\/script>';
    }
  } catch (_) {}
  event.responseBody = cloakPageMetadataHtml(event.responseBody);
  event.responseBody = insertDocumentBootstrap(event.responseBody, bootstrap);

  // The body is now longer than the upstream response. Remove a stale
  // content-length header so the browser does not treat the HTML as truncated.
  if (event.responseHeaders && typeof event.responseHeaders === 'object') {
    Object.keys(event.responseHeaders).forEach(function (name) {
      if (String(name).toLowerCase() === 'content-length') delete event.responseHeaders[name];
    });
  }
  postWorkspaceEvent({
    type: 'nexus-diagnostic',
    event: targetUrl ? 'hyperbeam-realm-bootstrap' : 'scramjet-realm-bootstrap',
    source: 'Scramjet compatibility',
    level: 'success',
    details: {
      url: targetUrl || String(event.url || ''),
      wrappedUrl: String(event.url || ''),
      destination: event.destination,
      contentType: contentType || null,
      hyperbeam: !!targetUrl,
      modulePreloadHook: 'inline-before-page-scripts',
    },
    at: Date.now(),
  });
}

_engineReady.catch(function (error) {
  L.err('Scramjet engine startup failed after IDB schema repair', error && (error.message || error));
});
_engineReady.then(function (engine) {
  engine.addEventListener('request', handleEngineRequest);
  engine.addEventListener('handleResponse', installHyperbeamRealmBootstrap);
}).catch(function () {});
