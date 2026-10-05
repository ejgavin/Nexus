(function () {
  'use strict';
  var player = document.getElementById('player');
  var start = document.getElementById('start');
  var stop = document.getElementById('stop');
  var status = document.getElementById('status');
  var output = document.getElementById('events');
  var runtime = document.getElementById('runtime');
  var playback = document.getElementById('playback');
  var protocol = document.getElementById('protocol');
  var protocolEvents = [], playbackTimer = null, lastPosition = null;
  var events = [], errors = [], running = false, startedAt = 0, timer = null;
  var channel = null, renderTimer = null;

  // Retain only selected scalar fields, never signed URLs, tokens or bodies.
  function record(data) {
    if (!running || !data || !/^(?:media\.|youtube\.(?:ump|verification)\.|startup-phase|transport-failed|page-error|navigation-complete)/.test(data.event || '')) return;
    var details = data.details || {}, safe = {};
    ['status', 'state', 'phase', 'currentTime', 'duration', 'readyState', 'networkState',
      'paused', 'errorCode', 'protectionStatus', 'value', 'partType', 'bytes', 'count', 'latencyMs', 'youtubeOrigin', 'translated'].forEach(function (key) {
      if (typeof details[key] === 'number' || typeof details[key] === 'boolean') safe[key] = details[key];
      else if (['state', 'phase'].indexOf(key) !== -1 && typeof details[key] === 'string') safe[key] = details[key].slice(0, 80);
    });
    events.unshift({ elapsedSeconds: Math.round((Date.now() - startedAt) / 1000), event: String(data.event).slice(0, 100), details: safe });
    events.length = Math.min(events.length, 80);
    if (/^youtube\./.test(data.event)) {
      protocolEvents.unshift(events[0]); protocolEvents.length = Math.min(protocolEvents.length, 60);
      protocol.textContent = JSON.stringify(protocolEvents, null, 2);
    }
    if (!renderTimer) renderTimer = setTimeout(function () {
      renderTimer = null; output.textContent = JSON.stringify(events, null, 2);
    }, 250);
    if (/transport-failed|page-error/.test(data.event)) status.textContent = 'Proxy startup failed. Check Nexus diagnostics; Stop cancels this test.';
    else if (/^media\./.test(data.event) && lastPosition === null) status.textContent = 'Media requests received. Playback has not yet been confirmed; press Play in the player.';
  }
  function samplePlayback() {
    if (!running) return;
    var videos = [], visited = 0;
    function scan(doc) {
      if (!doc || ++visited > 8) return;
      try {
        videos.push.apply(videos, Array.from(doc.querySelectorAll('video')));
        Array.from(doc.querySelectorAll('iframe')).forEach(function (frame) { scan(frame.contentDocument); });
      } catch (_) { /* Cross-origin descendants cannot be read. */ }
    }
    scan(player.contentDocument);
    if (!videos.length) return;
    var video = videos.sort(function (a, b) { return (Number(b.duration) || 0) - (Number(a.duration) || 0); })[0];
    var position = Number(video.currentTime) || 0;
    var advancing = lastPosition !== null && position > lastPosition + 0.1;
    lastPosition = position;
    playback.textContent = 'Playback position: ' + position.toFixed(1) + 's · ' +
      (video.error ? 'media error ' + video.error.code : video.paused ? 'paused' : advancing ? 'advancing' : 'not advancing') +
      ' · ready state ' + video.readyState;
    if (advancing && position >= 60) status.textContent = 'Playback observed advancing beyond 60 seconds. The 44–45 second failure did not occur in this run so far.';
    else if (advancing) status.textContent = 'Playback confirmed. Keep playing past 60 seconds.';
    record({ event: 'media.playback.sample', details: { currentTime: position, readyState: video.readyState, paused: video.paused, errorCode: video.error && video.error.code || 0 } });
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
    events = []; errors = []; protocolEvents = []; lastPosition = null;
    output.textContent = 'Waiting for the player…'; runtime.textContent = 'No errors observed.';
    protocol.textContent = 'No protocol events yet.'; playback.textContent = 'Playback position: not observed.';
    running = true; startedAt = Date.now(); start.disabled = true; stop.disabled = false;
    status.textContent = 'Starting Nexus. The player may need a moment to load.';
    player.src = '/embed.html?httpbridge=1&httpbridgews=1&longpollws=1&proxyobfuscate=0&adblock=0&scramjetlogs=1#' + url.href;
    playbackTimer = setInterval(samplePlayback, 1000);
    timer = setTimeout(function () {
      if (running && !events.some(function (item) { return /^media\./.test(item.event); })) status.textContent = 'No playback events after 30 seconds. Check the player for a Play button or startup error. Stop cancels this test.';
    }, 30000);
  });
  stop.addEventListener('click', function () {
    running = false; clearTimeout(timer); clearInterval(playbackTimer); player.removeAttribute('src');
    start.disabled = false; stop.disabled = true; status.textContent = 'Stopped — player unloaded. Press Start to retry.';
  });
  window.addEventListener('pagehide', function () { clearTimeout(timer); clearTimeout(renderTimer); clearInterval(playbackTimer); if (channel) channel.close(); });
})();
