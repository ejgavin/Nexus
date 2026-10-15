(function () {
  'use strict';
  var preferences = { state: {
    enableThumbnails: false, enableAutoplay: false, enableSkipCredits: true,
    enableAutoSkipSegments: false, enableDiscover: false, enableFeatured: false,
    enableDetailsModal: false, enableImageLogos: false, enableCarouselView: false,
    enableMinimalCards: false, forceCompactEpisodeView: true,
    sourceOrder: ['apollo', 'zcdn', 'nesterov', 'teapot', 'velora', 'vienna', 'chase', 'stellar', 'tokyo', 'shibuya', 'aphrodite'],
    enableSourceOrder: true, lastSuccessfulSource: null, enableLastSuccessfulSource: false,
    embedOrder: [], enableEmbedOrder: false, proxyTmdb: false, febboxKey: null,
    febboxUseMp4: false, debridToken: null, debridService: 'realdebrid', tidbKey: null,
    wyzieKey: null, enableLowPerformanceMode: true, enableNativeSubtitles: false,
    enableAutoSubtitleSync: true, chapterHideAhead: true, enableHoldToBoost: false,
    homeSectionOrder: ['watching'], bookmarkRowsToShow: 1, watchingRowsToShow: 1,
    manualSourceSelection: false, preferredMinimumResolution: 'none',
    enableDoubleClickToSeek: false, enableAutoResumeOnPlaybackError: true,
    enableNumberKeySeeking: true, enablePauseOverlay: false, enableGamepadControls: false,
    gamepadMapping: {}, keyboardShortcuts: {
      skipForward5: { key: 'ArrowRight' }, skipBackward5: { key: 'ArrowLeft' },
      skipForward10: { key: 'L' }, skipBackward10: { key: 'J' },
      skipForward1: { key: '.' }, skipBackward1: { key: ',' },
      nextEpisode: { key: 'P' }, previousEpisode: { key: 'O' },
      jumpTo0: { key: '0' }, jumpTo9: { key: '9' },
      increaseVolume: { key: 'ArrowUp' }, decreaseVolume: { key: 'ArrowDown' },
      mute: { key: 'M' }, toggleFullscreen: { key: 'F' }, toggleCaptions: { key: 'C' },
      randomCaption: { modifier: 'Shift', key: 'C' }, syncSubtitlesEarlier: { key: '[' },
      syncSubtitlesLater: { key: ']' }, toggleNativeSubtitles: { key: 'S' }, barrelRoll: { key: 'R' }
    },
    videoBrightness: 100, videoContrast: 100, videoSaturation: 100, videoHueRotate: 0,
    volumeBoost: 100, volumeBoostApplyMode: 'current', fullscreenHoldMode: 'crop',
    volumeBoostByTitle: {}, preferredAudioTrack: null, featuredDefaultApplied: true
  }, version: 0 };
  // Scramjet namespaces localStorage by destination host. Seed before frame.go
  // so Cinecat's synchronous welcome script and UI store see these immediately.
  function seedCinecatPreferences(storage, pageUrl) {
    var target;
    try { target = new URL(pageUrl); } catch (_) { return false; }
    if (!/^https?:$/.test(target.protocol) || !/(^|\.)cinecat\.eu$/i.test(target.hostname)) return false;
    var prefix = target.host + '@';
    function seedEnvelope(key, property, fallback, valid) {
      var parsed;
      try { parsed = JSON.parse(storage.getItem(prefix + key) || 'null'); } catch (_) {}
      var envelope = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed.state && typeof parsed.state === 'object' ? parsed : { state: parsed, version: 0 })
        : { state: {}, version: 0 };
      if (valid(envelope.state[property])) return;
      envelope.state[property] = fallback;
      storage.setItem(prefix + key, JSON.stringify(envelope));
    }
    try {
      storage.setItem(prefix + '__MW::preferences', JSON.stringify(preferences));
      seedEnvelope('__MW::locale', 'language', 'en', function (value) { return typeof value === 'string' && value.length > 0; });
      seedEnvelope('__MW::uiVariant', 'variant', 'new', function (value) { return value === 'new' || value === 'classic'; });
      storage.setItem(prefix + '__MW::languageWelcome.v1', 'done');
      return true;
    } catch (_) {
      // Do not stop navigation if storage is disabled or full.
      return false;
    }
  }
  window.__nexusSeedCinecatPreferences = seedCinecatPreferences;
}());
