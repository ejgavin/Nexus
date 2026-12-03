// Page-side service-worker handoff shared by the workspace and direct embeds.
(function (root) {
  'use strict';
  function basePath() {
    try {
      // An SVG entry can hydrate embed.html into an iframe with document.open/write.
      // That keeps the original embed.svg location even though assets and the
      // service worker live at the repository root. Prefer the explicit base
      // injected by embed.html in that case, or worker identity/scope checks
      // will incorrectly look beneath nexus-svg-cdn-experimental/.
      var configuredBase = root.NEXUS_BASE || root.__NEXUS_SVG_BASE;
      if (typeof configuredBase === 'string' && configuredBase.trim()) {
        var configuredUrl = new URL(configuredBase, root.location.href);
        if (configuredUrl.origin === root.location.origin) {
          return configuredUrl.pathname.replace(/\/?$/, '/');
        }
      }
      // Clean Netlify routes `/embed` and `/embed/` still resolve assets from
      // the site root; only real repository paths such as `/gh/.../embed.html`
      // should become a CDN package base.
      if (/^\/embed(?:\/|$)/.test(root.location.pathname)) return '/';
      return new URL('./', root.location.href).pathname;
    }
    catch (_) { return '/'; }
  }
  function isCurrent(worker, build) {
    try {
      var url = new URL(worker.scriptURL, root.location.href);
      return url.origin === root.location.origin && url.pathname === basePath() + '1k123.js' &&
        url.searchParams.get('build') === build;
    } catch (_) { return false; }
  }
  function wait(registration, build, options) {
    options = options || {};
    var container = root.navigator.serviceWorker;
    var timeoutMs = options.timeoutMs || 15000;
    var requireControl = options.requireControl !== false;
    return new Promise(function (resolve, reject) {
      var settled = false, poll, timer, updateStarted = false;
      var workers = [], lastMessages = new Map();
      function summary() {
        var result = { build: build, scope: registration.scope || null, requireControl: requireControl };
        ['active', 'waiting', 'installing'].forEach(function (key) {
          result[key] = registration[key] ? registration[key].scriptURL : null;
        });
        result.controller = container.controller ? container.controller.scriptURL : null;
        return result;
      }
      function report(status, extra) {
        if (options.onState) options.onState(status, Object.assign(summary(), extra || {}));
      }
      function finish(error) {
        if (settled) return;
        settled = true;
        clearTimeout(poll); clearTimeout(timer);
        container.removeEventListener('controllerchange', inspect);
        registration.removeEventListener('updatefound', inspect);
        workers.forEach(function (worker) { worker.removeEventListener('statechange', inspect); });
        lastMessages.clear();
        if (error) reject(error); else resolve(registration);
      }
      function request(worker, type) {
        if (!worker || (type !== 'nexus-worker-retire' && !isCurrent(worker, build))) return;
        var previous = lastMessages.get(worker);
        if (previous && previous.type === type && Date.now() - previous.at < 1000) return;
        lastMessages.set(worker, { type: type, at: Date.now() });
        try {
          worker.postMessage({ type: type, build: build });
          report(type === 'nexus-worker-activate' ? 'activating-waiting-worker' : type === 'nexus-worker-retire' ? 'releasing-old-worker-streams' : 'claiming-current-worker');
        } catch (error) { report('worker-handoff-message-failed', { message: String(error) }); }
      }
      function inspect() {
        if (settled) return;
        clearTimeout(poll);
        ['active', 'waiting', 'installing'].forEach(function (key) {
          var worker = registration[key];
          if (worker && workers.indexOf(worker) === -1) {
            workers.push(worker);
            worker.addEventListener('statechange', inspect);
          }
        });
        var active = registration.active;
        if (isCurrent(active, build) && active.state === 'activated') {
          if (!requireControl || container.controller === active) {
            report('current-worker-controlling'); finish(); return;
          }
          // Activation alone is not readiness: explicitly claim this document.
          request(active, 'nexus-worker-claim');
        } else {
          if (isCurrent(registration.waiting, build)) {
            request(registration.waiting, 'nexus-worker-activate');
            if (active && !isCurrent(active, build)) request(active, 'nexus-worker-retire');
          }
          if (isCurrent(registration.installing, build) && registration.installing.state === 'installed') {
            request(registration.installing, 'nexus-worker-activate');
          }
          // Do not start another update job while the correct worker installs
          // or waits. Re-registering cannot unblock a waiting worker.
          if (!updateStarted && !isCurrent(active, build) && !isCurrent(registration.waiting, build) && !isCurrent(registration.installing, build)) {
            updateStarted = true;
            report('updating-stale-worker');
            Promise.resolve().then(function () { return registration.update(); }).catch(function (error) {
              if (!settled) report('service-worker-update-failed', { message: String(error) });
            });
          }
        }
        poll = setTimeout(inspect, 100);
      }
      container.addEventListener('controllerchange', inspect);
      registration.addEventListener('updatefound', inspect);
      timer = setTimeout(function () {
        var error = new Error('current service worker did not ' + (requireControl ? 'take control' : 'activate') + ' within ' + timeoutMs + 'ms');
        error.name = 'NexusTimeoutError'; error.phase = 'service-worker handoff'; error.timeoutMs = timeoutMs;
        report('worker-handoff-timeout', { message: error.message }); finish(error);
      }, timeoutMs);
      inspect();
    });
  }
  var scopedRecovery = null, scopedRecoveryBuild = '';
  function proxyScope(build) {
    return basePath() + 'math/_' + encodeURIComponent(build) + '/';
  }
  function embedScope() {
    // Keep the established narrow embed scope on the normal deployment, but
    // place it beneath the repository directory when this app is CDN-hosted.
    var base = basePath();
    var relative = root.location.pathname.indexOf(base) === 0
      ? root.location.pathname.slice(base.length) : root.location.pathname;
    return base + (/^embed(?:\/|$)/.test(relative) ? 'embed' : 'embed.html');
  }
  function recover(build, options) {
    if (scopedRecovery && scopedRecoveryBuild === build) return scopedRecovery;
    scopedRecoveryBuild = build;
    var container = root.navigator.serviceWorker;
    var script = basePath() + '1k123.js?build=' + encodeURIComponent(build);
    options = options || {};
    // A legacy root worker can stay alive for an indefinitely streaming
    // respondWith(). Browsers expose no "stop worker" API to websites. These
    // more-specific registrations take over the embed and proxied routes
    // without unregistering the old worker or clearing anyone's site data.
    // /math/ itself may already be a blocked recovery registration. Never
    // recycle that scope: the build-specific route has no old streams/clients.
    var scopes = [proxyScope(build), embedScope()];
    if (options.onState) options.onState('recovering-stream-held-worker', { build: build, scopes: scopes });
    scopedRecovery = Promise.all(scopes.map(function (scope) {
      var lookupTimer;
      var lookup = Promise.race([
        Promise.resolve().then(function () { return container.getRegistration(scope); }).catch(function () { return null; }),
        new Promise(function (resolve) { lookupTimer = setTimeout(function () { resolve(null); }, 250); })
      ]);
      return lookup.then(function (existing) {
        clearTimeout(lookupTimer);
        if (existing && existing.scope === new URL(scope, root.location.href).href && isCurrent(existing.active, build) && existing.active.state === 'activated') {
          return existing;
        }
        var registering = new Promise(function (resolve, reject) {
          var deadline = setTimeout(function () { reject(new Error('recovery worker registration timed out for ' + scope)); }, 10000);
          Promise.resolve().then(function () { return container.register(script, { scope: scope, updateViaCache: 'none' }); }).then(function (registration) {
            clearTimeout(deadline); resolve(registration);
          }, function (error) { clearTimeout(deadline); reject(error); });
        });
        return registering.then(function (registration) {
          return wait(registration, build, { timeoutMs: 10000, requireControl: false, onState: options.onState });
        });
      });
    })).then(function (registrations) {
      if (options.onState) options.onState('scoped-worker-recovery-ready', { build: build, pageScope: registrations[0].scope, embedScope: registrations[1].scope });
      return registrations[1];
    }).catch(function (error) { scopedRecovery = null; throw error; });
    return scopedRecovery;
  }
  function prepare(registration, build, options) {
    options = options || {};
    // Once recovery scopes exist, update them directly on later loads rather
    // than waiting again for an old streaming root worker to retire.
    var lookupTimer;
    var lookup = Promise.race([
      Promise.resolve().then(function () { return root.navigator.serviceWorker.getRegistration(embedScope()); }).catch(function () { return null; }),
      new Promise(function (resolve) { lookupTimer = setTimeout(function () { resolve(null); }, 250); })
    ]);
    return lookup.then(function (existing) {
      clearTimeout(lookupTimer);
      if (existing && existing.scope === new URL(embedScope(), root.location.href).href) return recover(build, options);
      return wait(registration, build, options).then(function () {
        // Even a healthy root worker loses to a more-specific stale /math/
        // worker. Install the current route before creating a browsing frame.
        return recover(build, options);
      }).catch(function (error) {
        // A stuck update may never reach `waiting` (the browser can retain
        // an installing/activating worker behind an old fetch). Independent
        // scopes do not need that root update to finish first.
        if (registration.scope === new URL(basePath(), root.location.href).href) {
          if (options.onState) options.onState('root-recovery', { message: String(error), scope: registration.scope });
          return recover(build, options);
        }
        throw error;
      });
    });
  }
  root.NexusWorkerHandoff = { isCurrent: isCurrent, wait: wait, prepare: prepare, recover: recover, proxyScope: proxyScope, embedScope: embedScope };
})(window);
