/* Opt-in Nexus shell text obfuscation.
 *
 * This only changes the top-level Nexus document. The proxied page is inside
 * an iframe and is intentionally excluded so its application text and
 * scripts are never rewritten by this feature.
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'nexus-font-obfuscation-setting';
  var PUA_RE = /[\uE000-\uF8FF]/;
  var EXCLUDE = 'script,style,noscript,code,pre,svg,svg *,textarea,option,iframe,canvas,title,head,head *,meta,link,[data-no-obfuscate],.no-obfuscate,[data-lucide],.lucide,.lucide-icon';
  var maps = null;
  var reverse = null;
  var ready = false;
  var enabled = readInitialEnabled();
  var bootPromise = null;
  var observer = null;
  var moPending = false;
  var textNodes = new Set();
  var originalText = new WeakMap();
  var attributeNodes = new Set();
  var originalAttributes = new WeakMap();
  var clipboardInstalled = false;

  function readInitialEnabled() {
    var params = new URLSearchParams(location.search);
    var raw = params.get('obfuscate');
    if (raw === null) raw = params.get('fontobfuscate');
    if (raw === null) raw = params.get('font-obfuscation');
    if (raw !== null) return /^(1|true|all|on)$/i.test(raw);
    try { return localStorage.getItem(STORAGE_KEY) === '1'; } catch (_) { return false; }
  }

  function encode(text) {
    if (!maps || !text) return text;
    var out = '';
    for (var i = 0; i < text.length; i++) {
      var char = text[i];
      // Whitespace must retain its CSS collapsing behavior and width.
      out += /\s/.test(char) ? char : (maps[char] || char);
    }
    return out;
  }

  function decode(text) {
    if (!reverse || !text) return text;
    var out = '';
    for (var i = 0; i < text.length; i++) out += reverse[text[i]] || text[i];
    return out;
  }

  function excluded(element) {
    if (!element || element.nodeType !== 1) return true;
    try {
      if (element.matches(EXCLUDE) || element.closest(EXCLUDE) || element.closest('head')) return true;
    } catch (_) { return true; }
    if (element.tagName === 'INPUT') {
      var type = (element.getAttribute('type') || 'text').toLowerCase();
      // Editable fields remain normal so navigation, search, and settings
      // continue to work. The URL bar is handled separately by the shell.
      if (type === 'password' || type === 'hidden' || type === 'email' || type === 'url') return true;
      if (element.hasAttribute('data-no-obfuscate')) return true;
    }
    return false;
  }

  function mark(element) {
    if (!element || excluded(element)) return;
    element.classList.add('nexus-font-obfuscated');
    element.setAttribute('data-nexus-font-obfuscated', 'true');
  }

  function processTextNode(node) {
    var parent = node && node.parentElement;
    if (!parent || excluded(parent)) return;
    var text = node.nodeValue || '';
    if (!text.trim()) return;
    if (PUA_RE.test(text)) {
      textNodes.add(node);
      mark(parent);
      return;
    }
    var next = encode(text);
    if (next === text) return;
    originalText.set(node, text);
    textNodes.add(node);
    node.nodeValue = next;
    mark(parent);
  }

  function processElement(root) {
    if (!ready || !enabled || !root) return;
    if (root.nodeType === 3) {
      processTextNode(root);
      return;
    }
    if (root.nodeType !== 1 || excluded(root)) return;

    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        var parent = node.parentElement;
        if (!parent || excluded(parent)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    var nodes = [];
    var node;
    while ((node = walker.nextNode())) nodes.push(node);
    for (var i = 0; i < nodes.length; i++) processTextNode(nodes[i]);

    // Alt text can be exposed by the shell's visible images, but do not touch
    // editable values or native title attributes/tooltips.
    var alt = root.getAttribute && root.getAttribute('alt');
    if (alt && !PUA_RE.test(alt)) {
      var encodedAlt = encode(alt);
      if (encodedAlt !== alt) {
        originalAttributes.set(root, { alt: alt });
        attributeNodes.add(root);
        root.setAttribute('alt', encodedAlt);
        mark(root);
      }
    }
  }

  function sweep() {
    if (enabled && ready && document.body) processElement(document.body);
  }

  function scheduleSweep() {
    if (!enabled || !ready || moPending) return;
    moPending = true;
    var run = function () {
      moPending = false;
      sweep();
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 900 });
    else setTimeout(run, 180);
  }

  function setupClipboard() {
    if (clipboardInstalled) return;
    clipboardInstalled = true;
    document.addEventListener('copy', function (event) {
      if (!enabled || !ready) return;
      try {
        var selection = window.getSelection();
        if (!selection || !selection.rangeCount) return;
        var plain = decode(selection.toString());
        event.preventDefault();
        if (event.clipboardData) event.clipboardData.setData('text/plain', plain);
      } catch (_) {}
    });
  }

  function restore() {
    textNodes.forEach(function (node) {
      if (!node || !node.isConnected) return;
      var original = originalText.get(node);
      if (typeof original === 'string') node.nodeValue = original;
      if (node.parentElement) node.parentElement.removeAttribute('data-nexus-font-obfuscated');
    });
    attributeNodes.forEach(function (element) {
      if (!element || !element.isConnected) return;
      var attrs = originalAttributes.get(element);
      if (attrs && Object.prototype.hasOwnProperty.call(attrs, 'alt')) element.setAttribute('alt', attrs.alt);
      element.removeAttribute('data-nexus-font-obfuscated');
    });
    document.querySelectorAll('.nexus-font-obfuscated').forEach(function (element) {
      element.classList.remove('nexus-font-obfuscated');
    });
    textNodes.clear();
    attributeNodes.clear();
  }

  function installObserver() {
    if (observer || typeof MutationObserver === 'undefined' || !document.body) return;
    observer = new MutationObserver(function () { scheduleSweep(); });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function load() {
    if (!enabled) return Promise.resolve(false);
    if (ready) return Promise.resolve(true);
    if (bootPromise) return bootPromise;
    bootPromise = Promise.all([
      fetch('/plusjakartasans-obf-mappings.json', { cache: 'force-cache' }).then(function (r) { return r.json(); }),
      fetch('/plusjakartasans-obf-reverse-mappings.json', { cache: 'force-cache' }).then(function (r) { return r.json(); }),
    ]).then(function (result) {
      maps = result[0];
      reverse = result[1];
      if (!document.fonts || typeof document.fonts.load !== 'function') {
        throw new Error('Font Loading API is unavailable');
      }
      var face = '400 16px "NexusObfuscated"';
      var sample = maps.A || maps.a || '';
      return Promise.race([
        document.fonts.load(face, sample),
        new Promise(function (_, reject) {
          setTimeout(function () { reject(new Error('obfuscation font load timed out')); }, 5000);
        }),
      ]).then(function (faces) {
        var loaded = !!(faces && faces.length);
        var checked = typeof document.fonts.check !== 'function' || document.fonts.check(face, sample);
        if (!loaded || !checked) throw new Error('obfuscation font did not pass the mapped-glyph check');
        ready = true;
        setupClipboard();
        installObserver();
        sweep();
        return true;
      });
    }).catch(function () {
      bootPromise = null;
      return false;
    });
    return bootPromise;
  }

  function setEnabled(value) {
    var next = !!value;
    enabled = next;
    try { localStorage.setItem(STORAGE_KEY, next ? '1' : '0'); } catch (_) {}
    if (!next) {
      if (observer) { observer.disconnect(); observer = null; }
      restore();
    } else {
      load();
    }
    window.dispatchEvent(new CustomEvent('nexus-font-obfuscation-state', { detail: { enabled: enabled } }));
  }

  window.nexusFontObfuscation = {
    encode: encode,
    decode: decode,
    sweep: sweep,
    setEnabled: setEnabled,
    isEnabled: function () { return enabled; },
    isReady: function () { return ready; },
  };
  window.addEventListener('nexus-font-obfuscation-toggle', function (event) {
    setEnabled(!!(event.detail && event.detail.enabled));
  });

  if (enabled) load();
})();
