(function () {
  'use strict';
  // The about:blank launcher must be reachable directly from its own origin,
  // regardless of user agent. Keep the exception limited to this exact route.
  var pagePath = '';
  var appBase = '/';
  try {
    pagePath = window.location.pathname || '';
    if (document.currentScript && document.currentScript.src) {
      appBase = new URL('.', document.currentScript.src).pathname;
    }
  } catch (_) {}
  if (pagePath === appBase + 'aboutblanktesting' ||
      pagePath === appBase + 'aboutblanktesting/' ||
      pagePath === appBase + 'aboutblanktesting/index.html') return;

  var framed = false;
  try { framed = window.self !== window.top; } catch (_) { framed = true; }
  if (framed || /twitterbot/i.test(navigator.userAgent || '')) return;
  // This runs synchronously before the page's application scripts.
  window.stop();
  var gateEntry = window.location.href;
  try { if (document.currentScript && document.currentScript.src) gateEntry = document.currentScript.src; } catch (_) {}
  window.location.replace(new URL('access-denied.html', new URL('./', gateEntry)).href);
  document.open();
  document.write('<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><title>Access denied</title><style>body{background:#020810;color:#cbd5e1;font:16px system-ui;padding:40px}</style><p>Access denied</p>');
  document.close();
}());
