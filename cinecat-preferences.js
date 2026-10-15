(function () {
  'use strict';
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
