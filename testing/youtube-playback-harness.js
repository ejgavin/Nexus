(function () {
  'use strict';
  var player = document.getElementById('player');
  var start = document.getElementById('start');
  var stop = document.getElementById('stop');
  var status = document.getElementById('status');
  var output = document.getElementById('events');
  var runtime = document.getElementById('runtime');
  var events = [], errors = [], running = false, startedAt = 0, timer = null;
  var channel = null, renderTimer = null;

  // Retain only selected scalar fields, never signed URLs, tokens or bodies.
  function record(data) {
    if (!running || !data || !/^(?:media\.|youtube\.ump\.|startup-phase|transport-failed|page-error|navigation-complete)/.test(data.event || '')) return;
    var details = data.details || {}, safe = {};
    ['status', 'state', 'phase', 'currentTime', 'duration', 'readyState', 'networkState',
      'paused', 'errorCode', 'protectionStatus', 'value', 'partType', 'bytes', 'count'].forEach(function (key) {
      if (typeof details[key] === 'number' || typeof details[key] === 'boolean') safe[key] = details[key];
      else if (['state', 'phase'].indexOf(key) !== -1 && typeof details[key] === 'string') safe[key] = details[key].slice(0, 80);
    });
    events.unshift({ elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), event: String(data.event).slice(0, 100), details: safe });
    events.length = Math.min(events.length, 80);
    if (!renderTimer) renderTimer = setTimeout(function () {
      renderTimer = null; output.textContent = JSON.stringify(events, null, 2);
    }, 250);
    if (/transport-failed|page-error/.test(data.event)) status.textContent = 'Proxy startup failed. Check Nexus diagnostics; Stop cancels this test.';
    else if (/^media\./.test(data.event)) status.textContent = 'Player events received — keep playing beyond 60 seconds. Last event: ' + data.event;
  }
  function report(error) {
    errors.unshift(String(error && error.message || error || 'Unknown error').replace(/https?:\/\/\S+/g, '[URL omitted]').slice(0, 400));
    errors.length = Math.min(errors.length, 20); runtime.textContent = errors.join('\n');
  }
  window.addEventListener('error', function (event) { report(event.error || event.message); });
  window.addEventListener('unhandledrejection', function (event) { report(event.reason); });
  try {
    channel = new BroadcastChannel('nexus-diagnostics');
    channel.onmessage = function (event) { record(event.data); };
  } catch (error) { report(error); }
  window.addEventListener('message', function (event) {
    if (!running || event.source !== player.contentWindow || event.origin !== location.origin) return;
    var data = event.data || {};
    if (data.type === 'nexus-diagnostic') record(data);
    if (data.type === 'nexus-error') {
      status.textContent = 'Proxy startup failed. Open the runtime errors section for details.'; report(data.message);
    }
  });
  document.getElementById('controls').addEventListener('submit', function (event) {
    event.preventDefault();
    var url;
    try {
      url = new URL(document.getElementById('video').value);
      if (url.protocol !== 'https:' || !/^(www\.)?youtube\.com$/.test(url.hostname) || url.pathname !== '/watch' || !url.searchParams.get('v')) throw new Error('Use an HTTPS YouTube /watch?v=… URL.');
      if (location.protocol === 'file:') throw new Error('Open this test through the Nexus HTTP/HTTPS server, not file://.');
    } catch (error) { status.textContent = error.message; return; }
    events = []; errors = []; output.textContent = 'Waiting for the player…'; runtime.textContent = 'No errors observed.';
    running = true; startedAt = Date.now(); start.disabled = true; stop.disabled = false;
    status.textContent = 'Starting Nexus. The player may need a moment to load.';
    player.src = '/embed.html?httpbridge=1&httpbridgews=1&longpollws=1&proxyobfuscate=0&adblock=0&scramjetlogs=1#' + url.href;
    timer = setTimeout(function () {
      if (running && !events.some(function (item) { return /^media\./.test(item.event); })) status.textContent = 'No playback events after 30 seconds. Check the player for a Play button or startup error. Stop cancels this test.';
    }, 30000);
  });
  stop.addEventListener('click', function () {
    running = false; clearTimeout(timer); player.removeAttribute('src');
    start.disabled = false; stop.disabled = true; status.textContent = 'Stopped — player unloaded. Press Start to retry.';
  });
  window.addEventListener('pagehide', function () { clearTimeout(timer); clearTimeout(renderTimer); if (channel) channel.close(); });
})();
