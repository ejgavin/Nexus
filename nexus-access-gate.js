(function () {
  'use strict';
  var framed = false;
  try { framed = window.self !== window.top; } catch (_) { framed = true; }
  if (framed || /twitterbot/i.test(navigator.userAgent || '')) return;
  // This runs synchronously before the page's application scripts.
  window.stop();
  window.location.replace('/access-denied.html');
  document.open();
  document.write('<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><title>Access unavailable</title><style>body{background:#020810;color:#cbd5e1;font:16px system-ui;padding:40px}</style><p>This site is only available inside an iframe.</p>');
  document.close();
}());
