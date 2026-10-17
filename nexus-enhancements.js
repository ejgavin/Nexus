(function () {
  'use strict';

  var api = window.NexusApp;
  if (!api) return;

  var SESSION_KEY = 'nexus-session-v2';
  var CLOSED_KEY = 'nexus-closed-tabs-v1';
  var GROUPS_KEY = 'nexus-tab-groups-v1';
  var ADS_TOTAL_KEY = 'nexus-ads-blocked-total-v1';
  var MAX_DIAGNOSTICS = 240;
  var saveTimer = 0;
  var activeMenuTab = null;
  var diagnosticsByTab = new WeakMap();
  var unscopedDiagnostics = null;
  var adSession = 0;
  var adTotal = readNumber(ADS_TOTAL_KEY);
  var seenAdEvents = Object.create(null);
  var groups = readJson(GROUPS_KEY, [
    { id: 'media', name: 'Media', color: '#8b5cf6' },
    { id: 'social', name: 'Social', color: '#22c55e' },
    { id: 'work', name: 'Work', color: '#f59e0b' },
  ]);
  var closedTabs = readJson(CLOSED_KEY, []);
  var restoring = false;
  // A failed image is often a SPA's HTML fallback. Do not download that page
  // again on every audio update or whenever a tab-manager row is recreated.
  var faviconFailures = new Map();
  var tabManagerSignature = '';

  var icons = {
    tabs: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M8 5V3h8v2M8 9h8"/></svg>',
    shield: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 20 6v5c0 5.2-3.4 8.6-8 10-4.6-1.4-8-4.8-8-10V6l8-3Z"/><path d="m8.5 12 2.2 2.2 4.8-5"/></svg>',
    pulse: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h4l2.2-6 4.1 12 2.1-6H21"/></svg>',
    download: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m0 0 4-4m-4 4-4-4M4 19h16"/></svg>',
    upload: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V3m0 0 4 4m-4-4L8 7M4 19h16"/></svg>',
    speaker: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 10v4h4l5 4V6L9 10H5Z"/><path class="sound-wave wave-one" d="M17 9.5a4 4 0 0 1 0 5"/><path class="sound-wave wave-two" d="M19 7a7 7 0 0 1 0 10"/></svg>',
    muted: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 10v4h4l5 4V6L9 10H5Z"/><path d="m17 10 4 4m0-4-4 4"/></svg>',
    pin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 3 6 6m-8 3 5-5 5 5-2 2 3 3-1 1-3-3-2 2-5-5Z"/><path d="m10 14-6 6"/></svg>',
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>',
  };

  function readNumber(key) {
    var value = Number(localStorage.getItem(key));
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  function readJson(key, fallback) {
    try {
      var value = JSON.parse(localStorage.getItem(key) || 'null');
      return value == null ? fallback : value;
    } catch (_) { return fallback; }
  }

  function writeJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) {}
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>'"]/g, function (char) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char];
    });
  }

  function shortUrl(value) {
    try {
      var url = new URL(value);
      return url.hostname.replace(/^www\./, '') + (url.pathname !== '/' ? url.pathname : '');
    } catch (_) { return String(value || 'New tab'); }
  }

  function initials(tab) {
    var source = tab.title || shortUrl(tab.url) || 'N';
    var pieces = source.replace(/^www\./i, '').split(/[.\s_-]+/).filter(Boolean);
    return ((pieces[0] || 'N')[0] + (pieces.length > 1 ? pieces[1][0] : '')).toUpperCase().slice(0, 2);
  }

  function renderFavicon(element, tab) {
    if (!element || !tab) return;
    var source = String(tab.favicon || '');
    var fallback = initials(tab);
    element.title = tab.url ? shortUrl(tab.url) : 'New tab';
    if (element.__faviconSource === source) {
      element.__faviconFallback = fallback;
      if (!element.classList.contains('has-image')) element.textContent = fallback;
      return;
    }
    element.__faviconSource = source;
    element.__faviconFallback = fallback;
    element.classList.remove('has-image');
    element.textContent = fallback;
    if (!source) return;
    var failedAt = faviconFailures.get(source);
    if (failedAt != null && Date.now() - failedAt < 60000) return;
    faviconFailures.delete(source);
    var image = document.createElement('img');
    image.alt = '';
    image.decoding = 'async';
    image.onload = function () {
      if (element.__faviconSource !== source) return;
      faviconFailures.delete(source);
      element.textContent = '';
      element.appendChild(image);
      element.classList.add('has-image');
    };
    image.onerror = function () {
      faviconFailures.delete(source);
      faviconFailures.set(source, Date.now());
      while (faviconFailures.size > 64) faviconFailures.delete(faviconFailures.keys().next().value);
      if (element.__faviconSource !== source) return;
      element.classList.remove('has-image');
      element.textContent = element.__faviconFallback;
    };
    image.src = source;
  }

  function svgButton(id, label, icon, extraClass) {
    var button = document.createElement('button');
    button.id = id;
    button.type = 'button';
    button.className = 'btn nexus-tool-button ' + (extraClass || '');
    button.title = label;
    button.setAttribute('aria-label', label);
    button.innerHTML = icon;
    return button;
  }

  function emitStatus(text) {
    var target = document.getElementById('smsg');
    if (target) target.textContent = text;
    var toast = document.getElementById('nexus-toast');
    if (!toast) return;
    toast.textContent = text;
    toast.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () { toast.classList.remove('show'); }, 2200);
  }

  function closeFloating(except) {
    ['nexus-tab-drawer', 'nexus-ad-popover', 'nexus-diagnostics'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el && el !== except) el.classList.remove('open');
    });
    var menu = document.getElementById('nexus-tab-menu');
    if (menu && menu !== except) menu.classList.remove('open');
  }

  function injectUi() {
    var buttons = document.querySelector('#bar .btns');
    if (!buttons) return;
    if (document.getElementById('nexus-diagnostics')) return;

    var tabButton = svgButton('nexus-tab-manager-button', 'Search and manage tabs', icons.tabs);
    var adButton = svgButton('nexus-ad-button', 'Ad blocker', icons.shield, 'nexus-ad-button');
    var adCount = document.createElement('span');
    adCount.className = 'nexus-tool-count';
    adCount.textContent = '0';
    adButton.appendChild(adCount);
    var diagnosticsButton = document.getElementById('nexus-diagnostics-button');
    if (!diagnosticsButton) {
      diagnosticsButton = svgButton('nexus-diagnostics-button', 'Connection diagnostics', icons.pulse);
      diagnosticsButton.classList.add('nexus-diagnostics-trigger');
      diagnosticsButton.innerHTML = icons.pulse + '<span id="nexus-diagnostics-label">Diagnostics</span>';
    } else {
      diagnosticsButton.classList.add('nexus-tool-button', 'nexus-diagnostics-trigger');
    }
    buttons.insertBefore(tabButton, buttons.firstChild);
    buttons.insertBefore(adButton, tabButton.nextSibling);
    buttons.insertBefore(diagnosticsButton, adButton.nextSibling);

    var drawer = document.createElement('aside');
    drawer.id = 'nexus-tab-drawer';
    drawer.className = 'nexus-side-panel';
    drawer.setAttribute('aria-label', 'Tab manager');
    drawer.innerHTML =
      '<div class="nexus-panel-head"><div><small>Workspace</small><h3>Open tabs</h3></div><button class="nexus-panel-close" aria-label="Close">×</button></div>' +
      '<div class="nexus-tab-search-wrap"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg><input id="nexus-tab-search" placeholder="Search open tabs" autocomplete="off" /></div>' +
      '<div id="nexus-tab-manager-list"></div>' +
      '<div class="nexus-panel-foot"><button id="nexus-new-tab-action">New tab <kbd>⌘T</kbd></button><button id="nexus-reopen-tab-action">Reopen closed</button></div>';
    document.body.appendChild(drawer);

    var adPopover = document.createElement('section');
    adPopover.id = 'nexus-ad-popover';
    adPopover.className = 'nexus-popover';
    adPopover.innerHTML =
      '<div class="nexus-extension-head">' + icons.shield + '<div><strong>Shield</strong><span>Built-in content blocker</span></div><label class="nexus-switch"><input id="nexus-ad-toggle" type="checkbox" /><span></span></label></div>' +
      '<div class="nexus-ad-hero"><strong id="nexus-ad-tab-count">0</strong><span>blocked on this tab</span></div>' +
      '<div class="nexus-stat-row"><span>This session</span><b id="nexus-ad-session-count">0</b></div>' +
      '<div class="nexus-stat-row"><span>All time</span><b id="nexus-ad-total-count">0</b></div>' +
      '<p class="nexus-popover-note">Counts include blocked network requests and removed page elements.</p>';
    document.body.appendChild(adPopover);

    var diagnosticsPanel = document.createElement('aside');
    diagnosticsPanel.id = 'nexus-diagnostics';
    diagnosticsPanel.className = 'nexus-side-panel nexus-diagnostics-panel';
    diagnosticsPanel.innerHTML =
      '<div class="nexus-panel-head"><div><small id="nexus-diag-tab">Current tab</small><h3>Diagnostics</h3></div><button class="nexus-panel-close" aria-label="Close">×</button></div>' +
      '<div class="nexus-health" id="nexus-health"><span></span><div><b>Ready</b><small>Waiting for page activity</small></div></div>' +
      '<div class="nexus-diagnostic-grid">' +
        '<article><span>Page transport</span><strong id="nexus-diag-http">—</strong></article>' +
        '<article><span>SSE resources</span><strong id="nexus-diag-sse">Disabled</strong></article>' +
        '<article><span>WebSockets</span><strong id="nexus-diag-ws">Idle</strong></article>' +
        '<article><span>WebRTC media</span><strong id="nexus-diag-webrtc">Not used</strong></article>' +
        '<article><span>ICE path</span><strong id="nexus-diag-ice">—</strong></article>' +
        '<article><span>Last status</span><strong id="nexus-diag-status">—</strong></article>' +
        '<article><span>Avg. latency</span><strong id="nexus-diag-latency">—</strong></article>' +
      '</div>' +
      '<div class="nexus-diag-summary"><span><b id="nexus-diag-complete">0</b> completed</span><span><b id="nexus-diag-failed">0</b> failed</span></div>' +
      '<div class="nexus-diagnostic-sections">' +
        '<details class="nexus-diagnostics-section" open>' +
          '<summary><span>Requests</span><b id="nexus-diag-request-count">0</b></summary>' +
          '<div class="nexus-timeline-head"><span>Recent activity</span><button id="nexus-copy-diagnostics">Copy report</button></div>' +
          '<div id="nexus-diagnostic-timeline" class="nexus-timeline"><div class="nexus-empty">Open a page to begin monitoring.</div></div>' +
        '</details>' +
        '<details class="nexus-diagnostics-section" open>' +
          '<summary><span>Transport</span><b id="nexus-diag-transport-count">0</b></summary>' +
          '<div class="nexus-timeline-head"><span>Route and connection changes</span></div>' +
          '<div id="nexus-transport-timeline" class="nexus-timeline"><div class="nexus-empty">No transport changes yet.</div></div>' +
        '</details>' +
        '<details class="nexus-diagnostics-section nexus-websocket-traffic-section">' +
          '<summary><span>WebSocket traffic</span><b id="nexus-diag-ws-traffic-count">0</b></summary>' +
          '<div class="nexus-timeline-head"><span>Payloads · opt-in capture</span><button id="nexus-clear-websocket-traffic">Clear</button></div>' +
          '<div id="nexus-websocket-traffic-timeline" class="nexus-timeline nexus-websocket-traffic-timeline"><div class="nexus-empty">Enable WebSocket payload diagnostics in Advanced settings.</div></div>' +
        '</details>' +
        '<details class="nexus-diagnostics-section nexus-webrtc-section" open>' +
          '<summary><span>WebRTC detail</span><b id="nexus-diag-webrtc-count">0</b></summary>' +
          '<div class="nexus-webrtc-summary" id="nexus-webrtc-summary">Waiting for the WebRTC monitor to initialize.</div>' +
          '<pre id="nexus-webrtc-details" class="nexus-webrtc-details">Waiting for a proxied page to create an RTCPeerConnection.</pre>' +
        '</details>' +
        '<details class="nexus-diagnostics-section nexus-webrtc-prevention-section" open>' +
          '<summary><span>WebRTC blocking analysis</span><b id="nexus-diag-webrtc-block-count">0</b></summary>' +
          '<div id="nexus-webrtc-prevention-status" class="nexus-webrtc-prevention-status">No attempt observed</div>' +
          '<div id="nexus-webrtc-prevention-summary" class="nexus-webrtc-prevention-summary">Checking the browser, document policy, and peer-connection signals.</div>' +
          '<pre id="nexus-webrtc-prevention-evidence" class="nexus-webrtc-prevention-evidence">Waiting for WebRTC environment information.</pre>' +
          '<pre id="nexus-webrtc-prevention-details" class="nexus-webrtc-details">Waiting for a proxied page to create an RTCPeerConnection.</pre>' +
        '</details>' +
      '</div>';
    document.body.appendChild(diagnosticsPanel);

    var advancedSettings = document.querySelector('.settings-advanced');
    if (advancedSettings) {
      var diagnosticsLauncher = document.createElement('button');
      diagnosticsLauncher.id = 'nexus-open-diagnostics';
      diagnosticsLauncher.type = 'button';
      diagnosticsLauncher.innerHTML = icons.pulse + '<span><b>Open live diagnostics</b><small id="nexus-settings-transport">View transport, requests, WebSockets, WebRTC, and latency</small></span>';
      advancedSettings.appendChild(diagnosticsLauncher);
      diagnosticsLauncher.addEventListener('click', function () {
        var settingsPanel = document.getElementById('settings-panel');
        if (settingsPanel) settingsPanel.classList.remove('open');
        closeFloating(diagnosticsPanel);
        diagnosticsPanel.classList.add('open');
        renderDiagnostics();
      });
    }

    var menu = document.createElement('div');
    menu.id = 'nexus-tab-menu';
    menu.setAttribute('role', 'menu');
    menu.innerHTML =
      '<button data-tab-action="new-right">New tab to the right</button>' +
      '<button data-tab-action="duplicate">Duplicate</button>' +
      '<button data-tab-action="pin">Pin tab</button>' +
      '<div class="nexus-menu-divider"></div>' +
      '<div class="nexus-menu-label">Move to group</div>' +
      '<div id="nexus-tab-group-menu"></div>' +
      '<button data-tab-action="new-group">New group…</button>' +
      '<div class="nexus-menu-divider"></div>' +
      '<button data-tab-action="close-others">Close other tabs</button>' +
      '<button data-tab-action="close" class="danger">Close tab</button>';
    document.body.appendChild(menu);

    var toast = document.createElement('div');
    toast.id = 'nexus-toast';
    toast.setAttribute('role', 'status');
    document.body.appendChild(toast);

    tabButton.addEventListener('click', function (event) {
      event.stopPropagation();
      var opening = !drawer.classList.contains('open');
      closeFloating(opening ? drawer : null);
      drawer.classList.toggle('open', opening);
      if (opening) {
        renderTabManager();
        setTimeout(function () { document.getElementById('nexus-tab-search').focus(); }, 50);
      }
    });
    adButton.addEventListener('click', function (event) {
      event.stopPropagation();
      var opening = !adPopover.classList.contains('open');
      closeFloating(opening ? adPopover : null);
      adPopover.classList.toggle('open', opening);
      positionPopover(adPopover, adButton);
    });
    diagnosticsButton.addEventListener('click', function (event) {
      event.stopPropagation();
      var opening = !diagnosticsPanel.classList.contains('open');
      closeFloating(opening ? diagnosticsPanel : null);
      diagnosticsPanel.classList.toggle('open', opening);
      if (opening) renderDiagnostics();
    });
    drawer.querySelector('.nexus-panel-close').onclick = function () { drawer.classList.remove('open'); };
    diagnosticsPanel.querySelector('.nexus-panel-close').onclick = function () { diagnosticsPanel.classList.remove('open'); };
    document.getElementById('nexus-new-tab-action').onclick = function () { api.createTab(); drawer.classList.remove('open'); };
    document.getElementById('nexus-reopen-tab-action').onclick = reopenClosedTab;
    document.getElementById('nexus-tab-search').addEventListener('input', renderTabManager);
    document.getElementById('nexus-ad-toggle').addEventListener('change', function (event) {
      api.setAdblock(event.target.checked);
      updateAdUi();
      emitStatus(event.target.checked ? 'Shield enabled' : 'Shield disabled');
    });
    document.getElementById('nexus-copy-diagnostics').onclick = copyDiagnosticReport;
    var clearWebSocketTraffic = document.getElementById('nexus-clear-websocket-traffic');
    if (clearWebSocketTraffic) clearWebSocketTraffic.onclick = function () {
      diagnosticStateFor(api.getActiveTab()).websocketTraffic.length = 0;
      renderDiagnostics();
      emitStatus('WebSocket traffic cleared');
    };
    menu.addEventListener('click', handleMenuAction);
    document.addEventListener('click', function (event) {
      if (!event.target.closest('#nexus-ad-popover') && !event.target.closest('#nexus-ad-button')) adPopover.classList.remove('open');
      if (!event.target.closest('#nexus-tab-menu')) menu.classList.remove('open');
    });
  }

  function positionPopover(popover, anchor) {
    var rect = anchor.getBoundingClientRect();
    popover.style.top = Math.round(rect.bottom + 8) + 'px';
    popover.style.right = Math.max(12, Math.round(window.innerWidth - rect.right)) + 'px';
  }

  function enhanceTab(tab) {
    if (!tab || tab.__enhanced) return;
    tab.__enhanced = true;
    tab.meta = tab.meta || { pinned: false, group: '', ads: 0 };
    tab.button.draggable = true;

    var favicon = document.createElement('span');
    favicon.className = 'tab-favicon';
    tab.button.insertBefore(favicon, tab.titleEl);
    tab.faviconEl = favicon;
    renderFavicon(favicon, tab);
    tab.audioEl.innerHTML = icons.speaker;

    tab.button.addEventListener('click', function () {
      if (tab.__lazyUrl) {
        var target = tab.__lazyUrl;
        tab.__lazyUrl = '';
        setTimeout(function () { api.navigate(target); }, 0);
      }
      scheduleSave();
      renderTabManager();
      updateAdUi();
    });
    tab.button.addEventListener('contextmenu', function (event) {
      event.preventDefault();
      showTabMenu(tab, event.clientX, event.clientY);
    });
    tab.button.addEventListener('dragstart', function (event) {
      tab.button.classList.add('dragging');
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(tab.id));
    });
    tab.button.addEventListener('dragend', function () { tab.button.classList.remove('dragging'); scheduleSave(); });
    tab.button.addEventListener('dragover', function (event) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; });
    tab.button.addEventListener('drop', function (event) {
      event.preventDefault();
      var source = api.getTabs().find(function (item) { return String(item.id) === event.dataTransfer.getData('text/plain'); });
      if (source && source !== tab) api.reorderTab(source, tab);
      scheduleSave();
    });
    tab.audioEl.addEventListener('click', function () { setTimeout(function () { renderAudio(tab); }, 0); });

    var closeButton = tab.button.querySelector('.tab-close');
    closeButton.addEventListener('click', function (event) {
      if (!tab.meta.pinned) {
        rememberClosed(tab);
        scheduleSave();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      emitStatus('Unpin this tab before closing it');
    }, true);
    updateTabAppearance(tab);
  }

  function updateTabAppearance(tab) {
    if (!tab || !tab.button) return;
    tab.meta = tab.meta || { pinned: false, group: '', ads: 0 };
    tab.button.classList.toggle('pinned', !!tab.meta.pinned);
    tab.button.dataset.group = tab.meta.group || '';
    var group = groups.find(function (item) { return item.id === tab.meta.group; });
    tab.button.style.setProperty('--tab-group-color', group ? group.color : 'transparent');
    if (tab.faviconEl) renderFavicon(tab.faviconEl, tab);
    renderAudio(tab);
  }

  function renderAudio(tab) {
    if (!tab || !tab.audioEl) return;
    tab.audioEl.innerHTML = tab.audioMuted ? icons.muted : icons.speaker;
    tab.audioEl.title = tab.audioMuted ? 'Unmute tab' : 'Mute tab';
    tab.audioEl.setAttribute('aria-label', tab.audioEl.title);
    tab.button.classList.toggle('has-audio', !!tab.audioPlaying);
    tab.button.classList.toggle('muted', !!tab.audioMuted);
  }

  function enhanceAllTabs() {
    api.getTabs().forEach(function (tab) { enhanceTab(tab); updateTabAppearance(tab); });
    updateAdUi();
  }

  function rememberClosed(tab) {
    if (!tab || !tab.url) return;
    closedTabs.unshift({ url: tab.url, title: tab.title, meta: tab.meta, closedAt: Date.now() });
    closedTabs = closedTabs.slice(0, 20);
    writeJson(CLOSED_KEY, closedTabs);
  }

  function closeEnhancedTab(tab, force) {
    if (!tab) return;
    if (tab.meta && tab.meta.pinned && !force) {
      emitStatus('Unpin this tab before closing it');
      return;
    }
    rememberClosed(tab);
    api.closeTab(tab);
    scheduleSave();
    renderTabManager();
  }

  function reopenClosedTab() {
    var data = closedTabs.shift();
    if (!data) { emitStatus('No recently closed tabs'); return; }
    writeJson(CLOSED_KEY, closedTabs);
    var tab = api.createTab();
    enhanceTab(tab);
    tab.meta = Object.assign({ pinned: false, group: '', ads: 0 }, data.meta || {}, { pinned: false });
    api.navigate(data.url);
    updateTabAppearance(tab);
    document.getElementById('nexus-tab-drawer').classList.remove('open');
    scheduleSave();
  }

  function showTabMenu(tab, x, y) {
    activeMenuTab = tab;
    var menu = document.getElementById('nexus-tab-menu');
    var pin = menu.querySelector('[data-tab-action="pin"]');
    pin.textContent = tab.meta && tab.meta.pinned ? 'Unpin tab' : 'Pin tab';
    var groupMenu = document.getElementById('nexus-tab-group-menu');
    groupMenu.innerHTML = '<button data-tab-action="group" data-group=""><i style="--group-color:transparent"></i>No group</button>' + groups.map(function (group) {
      return '<button data-tab-action="group" data-group="' + escapeHtml(group.id) + '"><i style="--group-color:' + escapeHtml(group.color) + '"></i>' + escapeHtml(group.name) + '</button>';
    }).join('');
    menu.classList.add('open');
    var left = Math.min(x, window.innerWidth - menu.offsetWidth - 10);
    var top = Math.min(y, window.innerHeight - menu.offsetHeight - 10);
    menu.style.left = Math.max(8, left) + 'px';
    menu.style.top = Math.max(8, top) + 'px';
  }

  function handleMenuAction(event) {
    var actionButton = event.target.closest('[data-tab-action]');
    if (!actionButton || !activeMenuTab) return;
    var tab = activeMenuTab;
    var action = actionButton.dataset.tabAction;
    if (action === 'new-right') {
      var newTab = api.createTab(); enhanceTab(newTab);
      var tabs = api.getTabs(); var after = tabs[tabs.indexOf(tab) + 1];
      api.reorderTab(newTab, after || null);
    } else if (action === 'duplicate' && tab.url) {
      var duplicate = api.createTab(); enhanceTab(duplicate); duplicate.meta = Object.assign({}, tab.meta, { pinned: false, ads: 0 }); api.navigate(tab.url);
    } else if (action === 'pin') {
      tab.meta.pinned = !tab.meta.pinned;
      updateTabAppearance(tab);
      reorderPinnedTabs();
    } else if (action === 'group') {
      tab.meta.group = actionButton.dataset.group || '';
      updateTabAppearance(tab);
    } else if (action === 'new-group') {
      var name = window.prompt('Group name');
      if (name && name.trim()) {
        var palette = ['#38bdf8', '#f97316', '#ec4899', '#14b8a6', '#a78bfa'];
        var group = { id: 'group-' + Date.now(), name: name.trim().slice(0, 30), color: palette[groups.length % palette.length] };
        groups.push(group); writeJson(GROUPS_KEY, groups); tab.meta.group = group.id; updateTabAppearance(tab);
      }
    } else if (action === 'close-others') {
      api.getTabs().slice().forEach(function (item) { if (item !== tab && !(item.meta && item.meta.pinned)) closeEnhancedTab(item, true); });
      api.activateTab(tab);
    } else if (action === 'close') {
      closeEnhancedTab(tab, false);
    }
    document.getElementById('nexus-tab-menu').classList.remove('open');
    scheduleSave(); renderTabManager();
  }

  function reorderPinnedTabs() {
    var ordered = api.getTabs().slice().sort(function (a, b) { return Number(!!(b.meta && b.meta.pinned)) - Number(!!(a.meta && a.meta.pinned)); });
    ordered.forEach(function (tab) { api.reorderTab(tab, null); });
  }

  function renderTabManager() {
    var list = document.getElementById('nexus-tab-manager-list');
    if (!list) return;
    var drawer = document.getElementById('nexus-tab-drawer');
    if (!drawer || !drawer.classList.contains('open')) return;
    var query = String((document.getElementById('nexus-tab-search') || {}).value || '').toLowerCase().trim();
    var active = api.getActiveTab();
    var tabs = api.getTabs().filter(function (tab) {
      return !query || String(tab.title || '').toLowerCase().includes(query) || String(tab.url || '').toLowerCase().includes(query);
    });
    var signature = JSON.stringify([query, active && active.id, groups, tabs.map(function (tab) {
      return [tab.id, tab.title, tab.url, tab.favicon, !!(tab.meta && tab.meta.pinned), tab.meta && tab.meta.group];
    })]);
    if (signature === tabManagerSignature) return;
    tabManagerSignature = signature;
    list.innerHTML = '';
    if (!tabs.length) { list.innerHTML = '<div class="nexus-empty">No open tabs match that search.</div>'; return; }
    var buckets = [{ id: '', name: 'Ungrouped', color: '#64748b' }].concat(groups);
    buckets.forEach(function (group) {
      var groupTabs = tabs.filter(function (tab) { return (tab.meta && tab.meta.group || '') === group.id; });
      if (!groupTabs.length) return;
      var section = document.createElement('section');
      section.className = 'nexus-tab-manager-group';
      section.innerHTML = '<header><i style="--group-color:' + escapeHtml(group.color) + '"></i><span>' + escapeHtml(group.name) + '</span><b>' + groupTabs.length + '</b></header>';
      groupTabs.forEach(function (tab) {
        var row = document.createElement('div');
        row.className = 'nexus-managed-tab' + (tab === active ? ' active' : '');
        row.innerHTML = '<button class="nexus-managed-open"><span class="tab-favicon">' + escapeHtml(initials(tab)) + '</span><span><strong>' + escapeHtml(tab.title || shortUrl(tab.url)) + '</strong><small>' + escapeHtml(tab.url ? shortUrl(tab.url) : 'New tab') + '</small></span></button>' +
          '<button class="nexus-managed-pin" title="' + (tab.meta && tab.meta.pinned ? 'Unpin' : 'Pin') + '">' + icons.pin + '</button>' +
          '<button class="nexus-managed-close" title="Close">' + icons.close + '</button>';
        renderFavicon(row.querySelector('.tab-favicon'), tab);
        row.querySelector('.nexus-managed-open').onclick = function () {
          api.activateTab(tab);
          if (tab.__lazyUrl) { var url = tab.__lazyUrl; tab.__lazyUrl = ''; api.navigate(url); }
          document.getElementById('nexus-tab-drawer').classList.remove('open');
          scheduleSave();
        };
        row.querySelector('.nexus-managed-pin').onclick = function () { tab.meta.pinned = !tab.meta.pinned; updateTabAppearance(tab); reorderPinnedTabs(); renderTabManager(); scheduleSave(); };
        row.querySelector('.nexus-managed-close').onclick = function () { closeEnhancedTab(tab, false); };
        section.appendChild(row);
      });
      list.appendChild(section);
    });
  }

  function serializeSession() {
    var active = api.getActiveTab();
    return {
      version: 2,
      savedAt: Date.now(),
      activeId: active ? active.id : null,
      tabs: api.getTabs().map(function (tab) {
        return { id: tab.id, url: tab.url || tab.__lazyUrl || '', title: tab.title || '', home: !!tab.home, meta: Object.assign({ pinned: false, group: '', ads: 0 }, tab.meta || {}, { ads: 0 }) };
      }),
    };
  }

  function scheduleSave() {
    if (restoring) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () { writeJson(SESSION_KEY, serializeSession()); }, 180);
  }

  function restoreSession() {
    if (location.hash) return;
    var session = readJson(SESSION_KEY, null);
    if (!session || !Array.isArray(session.tabs) || !session.tabs.length) return;
    var useful = session.tabs.filter(function (tab) { return tab.url; });
    if (!useful.length) return;
    restoring = true;
    var base = api.getTabs()[0];
    var created = [];
    useful.slice(0, 12).forEach(function (data, index) {
      var tab = index === 0 ? base : api.createTab();
      enhanceTab(tab);
      tab.meta = Object.assign({ pinned: false, group: '', ads: 0 }, data.meta || {}, { ads: 0 });
      api.hydrateTab(tab, data);
      tab.__lazyUrl = data.url;
      updateTabAppearance(tab);
      created.push({ tab: tab, data: data });
    });
    var activeIndex = Math.max(0, useful.findIndex(function (data) { return data.id === session.activeId; }));
    var selected = created[activeIndex] || created[0];
    if (selected) {
      api.activateTab(selected.tab);
      selected.tab.__lazyUrl = '';
      api.navigate(selected.data.url);
    }
    restoring = false;
    reorderPinnedTabs();
    scheduleSave();
    emitStatus('Previous tabs restored');
  }

  function installLibraryTools() {
    var foot = document.getElementById('library-foot');
    if (!foot || document.getElementById('nexus-export-data')) return;
    var actions = document.createElement('div');
    actions.className = 'nexus-library-actions';
    actions.innerHTML = '<button id="nexus-export-data">' + icons.download + ' Export</button><button id="nexus-import-data">' + icons.upload + ' Import</button><input id="nexus-import-file" type="file" accept="application/json,.json" hidden="hidden" />';
    foot.appendChild(actions);
    document.getElementById('nexus-export-data').onclick = exportData;
    document.getElementById('nexus-import-data').onclick = function () { document.getElementById('nexus-import-file').click(); };
    document.getElementById('nexus-import-file').onchange = importData;
  }

  function exportData() {
    var library = api.getLibraryData();
    var payload = {
      product: 'Nexus', version: 2, exportedAt: new Date().toISOString(),
      bookmarks: library.bookmarks || [], history: library.history || [], groups: groups, session: serializeSession(),
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    var link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'nexus-data-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(function () { URL.revokeObjectURL(link.href); }, 1000);
    emitStatus('Nexus data exported');
  }

  function mergeByUrl(current, incoming, limit) {
    var seen = Object.create(null);
    return incoming.concat(current).filter(function (item) {
      if (!item || !item.url || seen[item.url]) return false;
      seen[item.url] = true; return true;
    }).slice(0, limit);
  }

  function importData(event) {
    var file = event.target.files && event.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var data = JSON.parse(String(reader.result || ''));
        var current = api.getLibraryData();
        api.setLibraryData({
          bookmarks: mergeByUrl(current.bookmarks || [], Array.isArray(data.bookmarks) ? data.bookmarks : [], 500),
          history: mergeByUrl(current.history || [], Array.isArray(data.history) ? data.history : [], 500),
        });
        if (Array.isArray(data.groups)) { groups = data.groups.slice(0, 20); writeJson(GROUPS_KEY, groups); }
        if (data.session && Array.isArray(data.session.tabs)) writeJson(SESSION_KEY, data.session);
        emitStatus('Bookmarks and history imported');
      } catch (error) { emitStatus('That file is not a valid Nexus export'); }
      event.target.value = '';
    };
    reader.readAsText(file);
  }

  function handleAdBlocked(data, source) {
    var id = data.id || [data.kind, data.url, data.at].join(':');
    if (seenAdEvents[id]) return;
    seenAdEvents[id] = Date.now();
    var sourceTab = source ? api.getTabForSource(source) : null;
    var tab = sourceTab || api.getActiveTab();
    if (tab) { tab.meta = tab.meta || {}; tab.meta.ads = Number(tab.meta.ads || 0) + Number(data.count || 1); }
    adSession += Number(data.count || 1);
    adTotal += Number(data.count || 1);
    try { localStorage.setItem(ADS_TOTAL_KEY, String(adTotal)); } catch (_) {}
    updateAdUi();
    addDiagnostic({ event: 'ad-blocked', source: 'Shield', level: 'success', at: data.at || Date.now(), details: { kind: data.kind || 'request', url: data.url || '' } }, tab);
  }

  function updateAdUi() {
    var active = api.getActiveTab();
    var tabCount = active && active.meta ? Number(active.meta.ads || 0) : 0;
    var top = document.querySelector('#nexus-ad-button .nexus-tool-count');
    if (top) top.textContent = tabCount > 999 ? '999+' : String(tabCount);
    var tabEl = document.getElementById('nexus-ad-tab-count'); if (tabEl) tabEl.textContent = String(tabCount);
    var sessionEl = document.getElementById('nexus-ad-session-count'); if (sessionEl) sessionEl.textContent = String(adSession);
    var totalEl = document.getElementById('nexus-ad-total-count'); if (totalEl) totalEl.textContent = String(adTotal);
    var toggle = document.getElementById('nexus-ad-toggle'); if (toggle) toggle.checked = api.getAdblockEnabled();
    var button = document.getElementById('nexus-ad-button'); if (button) button.classList.toggle('disabled', !api.getAdblockEnabled());
  }

  function normalizeDiagnostic(data) {
    return {
      event: String(data.event || data.message || 'activity'),
      source: String(data.source || (data.details && data.details.source) || 'Nexus'),
      level: data.level || (String(data.event || '').includes('failed') || String(data.event || '').includes('error') ? 'error' : 'info'),
      at: Number(data.at || Date.now()),
      details: data.details || {},
    };
  }

  function createDiagnosticState() {
    return {
      diagnostics: [],
      webrtcEvents: [],
      websocketTraffic: [],
      stats: { completed: 0, failed: 0, latencyTotal: 0, lastStatus: '—', websocket: 'Idle', pageTransport: '', websocketTransport: '', pageTransportAt: 0, websocketTransportAt: 0, sseReplacement: 'Disabled', sseReplacementAt: 0, sseReplacementRequests: 0, sseReplacementPolls: 0, sseReplacementBytes: 0 },
      requestStarts: Object.create(null),
      webrtc: createWebRtcState(),
    };
  }

  function diagnosticStateFor(tab) {
    if (!tab) {
      if (!unscopedDiagnostics) unscopedDiagnostics = createDiagnosticState();
      return unscopedDiagnostics;
    }
    var state = diagnosticsByTab.get(tab);
    if (!state) {
      state = createDiagnosticState();
      diagnosticsByTab.set(tab, state);
    }
    return state;
  }

  function diagnosticTabForData(data) {
    var details = data && data.details || {};
    var diagnosticUrl = details.pageUrl || details.url;
    if (diagnosticUrl) {
      try {
        var hostname = new URL(diagnosticUrl).hostname;
        var matches = api.getTabs().filter(function (tab) {
          try { return tab.url && new URL(tab.url).hostname === hostname; }
          catch (_) { return false; }
        });
        if (matches.length === 1) return matches[0];
      } catch (_) {}
    }
    return api.getActiveTab();
  }

  function createWebRtcState() {
    return {
      support: 'unknown',
      hook: 'unknown',
      peersCreated: 0,
      peersClosed: 0,
      activePeers: 0,
      connectedPeers: 0,
      failedPeers: 0,
      lastPeerId: '',
      lastApi: '',
      connectionState: '—',
      iceConnectionState: '—',
      iceGatheringState: '—',
      signalingState: '—',
      candidateCounts: { host: 0, srflx: 0, relay: 0, prflx: 0, other: 0 },
      protocolCounts: { udp: 0, tcp: 0, tls: 0, other: 0 },
      remoteCandidateCounts: { host: 0, srflx: 0, relay: 0, prflx: 0, other: 0 },
      remoteProtocolCounts: { udp: 0, tcp: 0, tls: 0, other: 0 },
      remoteCandidatesAdded: 0,
      candidateErrors: 0,
      iceErrors: [],
      localDescription: null,
      remoteDescription: null,
      mediaTracks: 0,
      dataChannels: 0,
      bytesReceived: 0,
      bytesSent: 0,
      packetsReceived: 0,
      packetsSent: 0,
      packetsLost: 0,
      mediaReceived: false,
      selectedPair: null,
      timeouts: 0,
      mediaNoProgress: 0,
      lastError: '',
      lastEvent: '—',
      lastEventAt: 0,
      monitorInjected: false,
      monitorContext: '',
      monitorReadyAt: 0,
      environment: null,
      constructorAttempts: 0,
      constructorFailures: 0,
      operationFailures: 0,
      blockingSignals: [],
      peerStates: Object.create(null),
    };
  }

  function updateWebRtcState(diagnosticState, item) {
    var eventName = String(item.event || '').toLowerCase().replace(/[._-]+/g, ' ');
    if (!/webrtc|ice candidate|peer connection/.test(eventName)) return;
    var rtc = diagnosticState.webrtc;
    var details = item.details || {};
    rtc.lastEvent = item.event;
    rtc.lastEventAt = item.at;
    var peerId = String(details.peerId || '');
    var peer = peerId ? (rtc.peerStates[peerId] || (rtc.peerStates[peerId] = { active: false, failed: false, candidates: {}, protocols: {} })) : null;
    if (peer) {
      peer.lastEvent = item.event;
      peer.lastEventAt = item.at;
      peer.api = details.api || peer.api || '';
      peer.pageUrl = details.pageUrl || peer.pageUrl || '';
    }
    if (details.localDescription) {
      rtc.localDescription = details.localDescription;
      if (peer) peer.localDescription = details.localDescription;
    }
    if (details.remoteDescription) {
      rtc.remoteDescription = details.remoteDescription;
      if (peer) peer.remoteDescription = details.remoteDescription;
    }
    if (eventName === 'page webrtc support') {
      rtc.support = details.available ? 'available' : 'unavailable';
      return;
    }
    if (eventName === 'page webrtc environment') {
      rtc.environment = details;
      var policy = details.permissionsPolicy || {};
      if (details.secureContext === false) rtc.blockingSignals.push('The proxied page is not in a secure context; browser WebRTC requirements may reject it.');
      if (details.api && details.api.implementation === 'missing') rtc.blockingSignals.push('RTCPeerConnection is missing in the proxied page context.');
      if (details.api && details.api.implementation === 'non-native or overridden') rtc.blockingSignals.push('RTCPeerConnection is present but was already replaced or wrapped before Nexus installed its monitor; a blocker or page shim may be intercepting it.');
      ['camera', 'microphone', 'displayCapture'].forEach(function (feature) {
        if (policy[feature] === 'blocked') rtc.blockingSignals.push('Permissions Policy reports ' + feature + ' as blocked; this can prevent media capture, but does not by itself prove that data-only WebRTC is blocked.');
      });
      return;
    }
    if (eventName === 'page webrtc injected') {
      rtc.monitorInjected = true;
      rtc.monitorContext = details.context || (details.isSubframe ? 'subframe' : 'top');
      return;
    }
    if (eventName === 'page webrtc inject failed') {
      rtc.hook = 'failed';
      rtc.lastError = details.error && (details.error.message || details.error.name) || details.message || 'WebRTC monitor injection failed';
      return;
    }
    if (eventName === 'page webrtc hook ready') {
      rtc.hook = details.wrapped ? 'installed' : 'not installed';
      rtc.monitorReadyAt = item.at;
      return;
    }
    if (eventName.indexOf('peer created') >= 0) {
      rtc.constructorAttempts += 1;
      rtc.peersCreated += 1;
      rtc.activePeers += 1;
      rtc.lastPeerId = peerId;
      rtc.lastApi = details.api || '';
      if (peer) { peer.active = true; peer.createdAt = item.at; peer.config = details.config || null; }
    }
    if (eventName.indexOf('peer closed') >= 0) {
      rtc.peersClosed += 1;
      if (peer && peer.active) { peer.active = false; rtc.activePeers = Math.max(0, rtc.activePeers - 1); }
      if (peer) peer.closedAt = item.at;
    }
    if (eventName.indexOf('ice candidate error') >= 0) {
      rtc.candidateErrors += 1;
      rtc.lastError = details.errorText || ('ICE error ' + (details.errorCode || 'unknown'));
      var iceError = {
        at: item.at,
        peerId: peerId,
        code: details.errorCode || null,
        text: details.errorText || '',
        url: details.url || '',
        address: details.address || '',
        port: details.port || null,
      };
      rtc.iceErrors.unshift(iceError);
      if (rtc.iceErrors.length > 16) rtc.iceErrors.length = 16;
      if (peer) {
        peer.candidateErrors = (peer.candidateErrors || 0) + 1;
        peer.iceErrors = peer.iceErrors || [];
        peer.iceErrors.unshift(iceError);
        if (peer.iceErrors.length > 8) peer.iceErrors.length = 8;
      }
    }
    if (eventName.indexOf('peer constructor failed') >= 0 || eventName.indexOf('hook failed') >= 0 || eventName.indexOf('stats failed') >= 0) {
      if (eventName.indexOf('peer constructor failed') >= 0) {
        rtc.constructorAttempts += 1;
        rtc.constructorFailures += 1;
        rtc.failedPeers += 1;
      } else if (eventName.indexOf('stats failed') < 0) {
        rtc.operationFailures += 1;
      }
      rtc.lastError = details.error && (details.error.message || details.error.name) || details.message || item.event;
      if (details.blockingSignal) rtc.blockingSignals.push(String(details.blockingSignal));
    }
    if (eventName.indexOf('connection timeout') >= 0 || eventName.indexOf('media no progress') >= 0) {
      if (eventName.indexOf('media no progress') >= 0) rtc.mediaNoProgress += 1;
      else rtc.timeouts += 1;
      rtc.failedPeers += 1;
      rtc.lastError = details.reason || item.event;
      if (details.blockingSignal) rtc.blockingSignals.push(String(details.blockingSignal));
      if (peer) { peer.timedOut = eventName.indexOf('connection timeout') >= 0; peer.mediaNoProgress = eventName.indexOf('media no progress') >= 0; }
    }
    if (eventName === 'page webrtc ice candidate') {
      var candidate = details.candidate || {};
      var kind = String(candidate.candidateType || 'other').toLowerCase();
      kind = Object.prototype.hasOwnProperty.call(rtc.candidateCounts, kind) ? kind : 'other';
      rtc.candidateCounts[kind] += 1;
      var protocol = String(candidate.protocol || 'other').toLowerCase();
      protocol = Object.prototype.hasOwnProperty.call(rtc.protocolCounts, protocol) ? protocol : 'other';
      rtc.protocolCounts[protocol] += 1;
      rtc.lastPeerId = peerId || rtc.lastPeerId;
      if (peer) {
        peer.candidates[kind] = (peer.candidates[kind] || 0) + 1;
        peer.protocols[protocol] = (peer.protocols[protocol] || 0) + 1;
      }
    }
    if (eventName === 'page webrtc addicecandidate complete') {
      var remoteCandidate = details.candidate || {};
      if (!remoteCandidate.end) {
        var remoteKind = String(remoteCandidate.candidateType || 'other').toLowerCase();
        remoteKind = Object.prototype.hasOwnProperty.call(rtc.remoteCandidateCounts, remoteKind) ? remoteKind : 'other';
        var remoteProtocol = String(remoteCandidate.protocol || 'other').toLowerCase();
        remoteProtocol = Object.prototype.hasOwnProperty.call(rtc.remoteProtocolCounts, remoteProtocol) ? remoteProtocol : 'other';
        rtc.remoteCandidateCounts[remoteKind] += 1;
        rtc.remoteProtocolCounts[remoteProtocol] += 1;
        rtc.remoteCandidatesAdded += 1;
        if (peer) {
          peer.remoteCandidates = peer.remoteCandidates || {};
          peer.remoteProtocols = peer.remoteProtocols || {};
          peer.remoteCandidates[remoteKind] = (peer.remoteCandidates[remoteKind] || 0) + 1;
          peer.remoteProtocols[remoteProtocol] = (peer.remoteProtocols[remoteProtocol] || 0) + 1;
          peer.remoteCandidatesAdded = (peer.remoteCandidatesAdded || 0) + 1;
        }
      }
    }
    if (/icegatheringstatechange|iceconnectionstatechange|connectionstatechange|signalingstatechange/.test(eventName)) {
      rtc.connectionState = details.connectionState || rtc.connectionState;
      rtc.iceConnectionState = details.iceConnectionState || rtc.iceConnectionState;
      rtc.iceGatheringState = details.iceGatheringState || rtc.iceGatheringState;
      rtc.signalingState = details.signalingState || rtc.signalingState;
      if (peer) {
        peer.connectionState = rtc.connectionState;
        peer.iceConnectionState = rtc.iceConnectionState;
        peer.iceGatheringState = rtc.iceGatheringState;
        peer.signalingState = rtc.signalingState;
        if (rtc.connectionState === 'connected' || rtc.connectionState === 'completed' || rtc.iceConnectionState === 'connected' || rtc.iceConnectionState === 'completed') peer.connected = true;
        if ((rtc.connectionState === 'failed' || rtc.iceConnectionState === 'failed') && !peer.failed) { peer.failed = true; rtc.failedPeers += 1; }
      }
      rtc.connectedPeers = Object.keys(rtc.peerStates).filter(function (id) { return rtc.peerStates[id].connected && rtc.peerStates[id].active; }).length;
    }
    if (eventName.indexOf('track') >= 0) {
      rtc.mediaTracks += 1;
      if (peer) peer.mediaTracks = (peer.mediaTracks || 0) + 1;
    }
    if (eventName.indexOf('datachannel') >= 0) {
      rtc.dataChannels += 1;
      if (peer) peer.dataChannels = (peer.dataChannels || 0) + 1;
    }
    if (eventName.indexOf('stats') >= 0 && details.bytesReceived != null) {
      rtc.bytesReceived = Number(details.bytesReceived) || 0;
      rtc.bytesSent = Number(details.bytesSent) || 0;
      rtc.packetsReceived = Number(details.packetsReceived) || 0;
      rtc.packetsSent = Number(details.packetsSent) || 0;
      rtc.packetsLost = Number(details.packetsLost) || 0;
      rtc.mediaReceived = !!details.mediaReceived;
      rtc.selectedPair = details.selectedPair || null;
      rtc.lastPeerId = peerId || rtc.lastPeerId;
      if (peer) {
        peer.bytesReceived = rtc.bytesReceived;
        peer.bytesSent = rtc.bytesSent;
        peer.packetsLost = rtc.packetsLost;
        peer.mediaReceived = rtc.mediaReceived;
        peer.selectedPair = rtc.selectedPair;
      }
    }
    if (eventName.indexOf('ice candidate error') >= 0 && details.blockingSignal) rtc.blockingSignals.push(String(details.blockingSignal));
  }

  function webRtcReport(rtc) {
    if (!rtc) return {};
    return {
      status: webRtcStatusLabel(rtc),
      support: rtc.support,
      hook: rtc.hook,
      peersCreated: rtc.peersCreated,
      peersClosed: rtc.peersClosed,
      activePeers: rtc.activePeers,
      connectedPeers: rtc.connectedPeers,
      failedPeers: rtc.failedPeers,
      lastPeerId: rtc.lastPeerId,
      lastApi: rtc.lastApi,
      states: {
        connection: rtc.connectionState,
        iceConnection: rtc.iceConnectionState,
        iceGathering: rtc.iceGatheringState,
        signaling: rtc.signalingState,
      },
      candidateCounts: rtc.candidateCounts,
      protocolCounts: rtc.protocolCounts,
      remoteCandidateCounts: rtc.remoteCandidateCounts,
      remoteProtocolCounts: rtc.remoteProtocolCounts,
      remoteCandidatesAdded: rtc.remoteCandidatesAdded,
      candidateErrors: rtc.candidateErrors,
      iceErrors: rtc.iceErrors,
      localDescription: rtc.localDescription,
      remoteDescription: rtc.remoteDescription,
      mediaTracks: rtc.mediaTracks,
      dataChannels: rtc.dataChannels,
      bytesReceived: rtc.bytesReceived,
      bytesSent: rtc.bytesSent,
      packetsReceived: rtc.packetsReceived,
      packetsSent: rtc.packetsSent,
      packetsLost: rtc.packetsLost,
      mediaReceived: rtc.mediaReceived,
      selectedPair: rtc.selectedPair,
      timeouts: rtc.timeouts,
      mediaNoProgress: rtc.mediaNoProgress,
      lastError: rtc.lastError,
      lastEvent: rtc.lastEvent,
      lastEventAt: rtc.lastEventAt,
      monitor: {
        injected: !!rtc.monitorInjected,
        context: rtc.monitorContext || '',
        readyAt: rtc.monitorReadyAt || 0,
      },
      peers: Object.keys(rtc.peerStates).map(function (id) {
        var peer = rtc.peerStates[id];
        return {
          peerId: id,
          api: peer.api || '',
          active: !!peer.active,
          createdAt: peer.createdAt || 0,
          closedAt: peer.closedAt || 0,
          states: {
            connection: peer.connectionState || '—',
            iceConnection: peer.iceConnectionState || '—',
            iceGathering: peer.iceGatheringState || '—',
            signaling: peer.signalingState || '—',
          },
          config: peer.config || null,
          candidates: peer.candidates || {},
          protocols: peer.protocols || {},
          remoteCandidates: peer.remoteCandidates || {},
          remoteProtocols: peer.remoteProtocols || {},
          remoteCandidatesAdded: peer.remoteCandidatesAdded || 0,
          candidateErrors: peer.candidateErrors || 0,
          iceErrors: peer.iceErrors || [],
          localDescription: peer.localDescription || null,
          remoteDescription: peer.remoteDescription || null,
          mediaTracks: peer.mediaTracks || 0,
          dataChannels: peer.dataChannels || 0,
          bytesReceived: peer.bytesReceived || 0,
          bytesSent: peer.bytesSent || 0,
          packetsLost: peer.packetsLost || 0,
          mediaReceived: !!peer.mediaReceived,
          selectedPair: peer.selectedPair || null,
          timedOut: !!peer.timedOut,
          mediaNoProgress: !!peer.mediaNoProgress,
          lastEvent: peer.lastEvent || '—',
          lastEventAt: peer.lastEventAt || 0,
        };
      }),
    };
  }

  function webRtcStatusLabel(rtc) {
    if (!rtc) return 'not-initialized';
    if (rtc.support === 'unavailable') return 'unavailable';
    if (rtc.failedPeers > 0 || rtc.timeouts > 0) return rtc.mediaReceived ? 'recovered' : 'issue-detected';
    if (rtc.mediaReceived) return 'media-flowing';
    if (rtc.connectedPeers > 0 || rtc.connectionState === 'connected' || rtc.iceConnectionState === 'completed') return 'connected-no-media';
    if (rtc.peersCreated > 0) return 'negotiating';
    if (rtc.hook === 'failed') return 'monitor-failed';
    if (rtc.support === 'available' && rtc.hook === 'installed') return 'available-not-used';
    if (rtc.support === 'available') return 'available-monitor-pending';
    if (rtc.monitorInjected) return 'monitor-injected';
    return 'not-initialized';
  }

  function webRtcPreventionReport(rtc) {
    rtc = rtc || createWebRtcState();
    var env = rtc.environment || {};
    var api = env.api || {};
    var policy = env.permissionsPolicy || {};
    var signals = [];
    var status = 'not-observed';
    var mechanism = 'none observed';
    var confidence = 'none';
    var attempted = rtc.constructorAttempts > 0 || rtc.peersCreated > 0 || rtc.constructorFailures > 0;
    var candidateTotal = Object.keys(rtc.candidateCounts || {}).reduce(function (sum, key) {
      return sum + (Number(rtc.candidateCounts[key]) || 0);
    }, 0);
    var remoteCandidateTotal = Object.keys(rtc.remoteCandidateCounts || {}).reduce(function (sum, key) {
      return sum + (Number(rtc.remoteCandidateCounts[key]) || 0);
    }, 0);
    if (rtc.remoteDescription && Number(rtc.remoteDescription.candidateCount) > remoteCandidateTotal) {
      remoteCandidateTotal = Number(rtc.remoteDescription.candidateCount) || 0;
    }
    var turnConfigured = Object.keys(rtc.peerStates || {}).some(function (id) {
      var servers = rtc.peerStates[id].config && rtc.peerStates[id].config.iceServers || [];
      return servers.some(function (server) {
        return (server.urls || []).some(function (url) { return /^turns?:/i.test(String(url || '')); });
      });
    });
    var relayObserved = Number(rtc.candidateCounts && rtc.candidateCounts.relay) > 0 ||
      Number(rtc.remoteCandidateCounts && rtc.remoteCandidateCounts.relay) > 0 ||
      !!(rtc.localDescription && rtc.localDescription.candidates && rtc.localDescription.candidates.relay) ||
      !!(rtc.remoteDescription && rtc.remoteDescription.candidates && rtc.remoteDescription.candidates.relay);
    var hasIceFailure = rtc.candidateErrors > 0 || rtc.iceConnectionState === 'failed' || rtc.connectionState === 'failed';
    var hasConnectionTimeout = rtc.timeouts > 0;
    var policyMediaBlocked = policy.camera === 'blocked' || policy.microphone === 'blocked' || policy.displayCapture === 'blocked';

    function addSignal(value) {
      value = String(value || '');
      if (value && signals.indexOf(value) < 0) signals.push(value);
    }

    if (env.secureContext === false) {
      status = 'blocked';
      mechanism = 'secure-context requirement';
      confidence = 'high';
      addSignal('The page reports an insecure context. WebRTC APIs may be unavailable or rejected outside HTTPS (localhost is a browser exception).');
    }
    if (api.implementation === 'missing' || rtc.support === 'unavailable') {
      status = 'blocked';
      mechanism = 'WebRTC API unavailable';
      confidence = 'high';
      addSignal('The proxied page cannot see a usable RTCPeerConnection constructor.');
    }
    if (api.implementation === 'non-native or overridden') {
      if (status === 'not-observed') {
        status = 'possible-interception';
        mechanism = 'constructor replaced before monitoring';
        confidence = 'medium';
      }
      addSignal('The page exposed a non-native RTCPeerConnection implementation before Nexus installed its observer. This is consistent with an extension, browser shim, or page-level blocker, but is not proof of blocking.');
    }
    if (rtc.hook === 'failed') {
      if (status === 'not-observed') {
        status = 'monitor-failed';
        mechanism = 'diagnostic hook failed';
        confidence = 'high';
      }
      addSignal('Nexus could not install its observational WebRTC hook, so later page activity cannot be classified reliably.');
    }
    if (rtc.constructorFailures > 0) {
      status = 'blocked';
      mechanism = 'RTCPeerConnection construction rejected';
      confidence = 'high';
      addSignal(rtc.constructorFailures + ' RTCPeerConnection construction attempt' + (rtc.constructorFailures === 1 ? '' : 's') + ' failed. The browser, policy, or an installed blocker rejected the API call.');
    }
    if (rtc.operationFailures > 0) {
      if (status === 'not-observed') {
        status = 'negotiation-rejected';
        mechanism = 'WebRTC operation rejected';
        confidence = 'medium';
      }
      addSignal(rtc.operationFailures + ' WebRTC operation' + (rtc.operationFailures === 1 ? '' : 's') + ' rejected during negotiation.');
    }
    if (policyMediaBlocked) {
      if (status === 'not-observed') {
        status = 'policy-limited';
        mechanism = 'Permissions Policy';
        confidence = 'high';
      }
      ['camera', 'microphone', 'displayCapture'].forEach(function (feature) {
        if (policy[feature] === 'blocked') addSignal('Permissions Policy denies ' + feature + '. This can block media capture, but it does not automatically block data-channel WebRTC.');
      });
    }
    if (hasIceFailure || hasConnectionTimeout) {
      if (rtc.mediaReceived) {
        status = 'recovered';
        mechanism = 'ICE/network path recovered';
        confidence = 'high';
      } else if (status !== 'blocked' && status !== 'monitor-failed') {
        status = 'likely-network-block';
        mechanism = 'ICE negotiation or network path';
        confidence = hasIceFailure ? 'high' : 'medium';
      }
      if (rtc.candidateErrors > 0) addSignal(rtc.candidateErrors + ' ICE candidate error' + (rtc.candidateErrors === 1 ? '' : 's') + ' was reported by the browser.');
      if (rtc.iceConnectionState === 'failed' || rtc.connectionState === 'failed') addSignal('The browser moved the ICE or peer connection state to failed.');
      if (hasConnectionTimeout) addSignal(rtc.timeouts + ' connection timeout' + (rtc.timeouts === 1 ? '' : 's') + ' occurred before the peer reached connected/completed.');
      if (Number(rtc.candidateCounts && rtc.candidateCounts.srflx) > 0) addSignal('A server-reflexive UDP candidate was gathered. This proves UDP STUN discovery worked, but it does not prove that UDP media can reach the remote media server.');
      if (remoteCandidateTotal > 0) addSignal(remoteCandidateTotal + ' remote ICE candidate' + (remoteCandidateTotal === 1 ? '' : 's') + ' was present in signaling or added by the application.');
      else if (rtc.remoteDescription) addSignal('A remote description was set, but no remote ICE candidate was observed in its SDP or through addIceCandidate. This points toward incomplete signaling rather than a local API block.');
      if (!relayObserved) addSignal(turnConfigured ? 'TURN was configured, but no relay candidate was gathered.' : 'No TURN relay path was configured or observed, so the connection had no relay fallback when direct ICE failed.');
      (rtc.iceErrors || []).slice(0, 5).forEach(function (error) {
        addSignal('ICE error ' + (error.code || 'unknown') + (error.text ? ': ' + error.text : '') + (error.url ? ' (' + error.url + ')' : ''));
      });
      addSignal('This is evidence of an unreachable or filtered ICE path, but the report cannot distinguish a Wi-Fi policy from bad ICE servers or an application signaling bug by itself.');
    }
    (rtc.blockingSignals || []).forEach(addSignal);
    if (attempted && status === 'not-observed') {
      status = rtc.mediaReceived || rtc.connectedPeers > 0 ? 'not-blocked' : 'negotiating';
      mechanism = rtc.mediaReceived ? 'connection established' : 'ICE negotiation in progress';
      confidence = rtc.mediaReceived || rtc.connectedPeers > 0 ? 'high' : 'none';
      if (candidateTotal === 0) addSignal('A peer was created, but no ICE candidates have been observed yet. The application may not have started gathering or the browser has not emitted candidates.');
      else addSignal(candidateTotal + ' ICE candidate' + (candidateTotal === 1 ? '' : 's') + ' observed; WebRTC is not blocked at the constructor layer.');
    }
    if (!attempted && status === 'not-observed') {
      if (rtc.support === 'available' && rtc.hook === 'installed') {
        mechanism = 'no WebRTC attempt observed';
        confidence = 'none';
        addSignal('The API and monitor are available, but the page has not created an RTCPeerConnection. A network-level block cannot be tested until the page attempts ICE negotiation.');
      } else if (rtc.monitorInjected || rtc.support === 'unknown') {
        mechanism = 'monitor has not completed';
        confidence = 'none';
        addSignal('The proxied page has not reported enough information to decide whether WebRTC is blocked.');
      }
    }
    if (rtc.lastError) addSignal('Last browser/monitor error: ' + rtc.lastError);
    if (!signals.length) addSignal('No WebRTC blocking signal has been observed.');

    var headline = {
      blocked: 'WebRTC is being prevented at the API or security-policy layer.',
      'likely-network-block': 'WebRTC reached ICE, but the connection path is likely failing or filtered.',
      'possible-interception': 'WebRTC was replaced before Nexus could observe the native API.',
      'policy-limited': 'A Permissions Policy restriction may prevent media capture.',
      'negotiation-rejected': 'A WebRTC negotiation operation was rejected.',
      'monitor-failed': 'The WebRTC monitor could not be installed.',
      'not-blocked': 'WebRTC passed the observed connection checks.',
      negotiating: 'WebRTC is active, but negotiation has not completed.',
      recovered: 'WebRTC had a connection issue but later recovered.',
      'not-observed': 'No WebRTC attempt has been observed yet.',
    }[status] || 'WebRTC status is inconclusive.';
    var nextCheck = status === 'not-observed'
      ? 'Trigger the site action that starts its call, stream, or data channel; then review the ICE and state events.'
      : (status === 'likely-network-block'
        ? 'Compare candidate types/protocols and ICE errors. Host-only candidates, zero candidates, or repeated ICE failure are the strongest network-block clues.'
        : 'Use the event list and per-peer data below to identify the first rejected API call or failed ICE transition.');

    return {
      status: status,
      mechanism: mechanism,
      confidence: confidence,
      headline: headline,
      nextCheck: nextCheck,
      attempted: attempted,
      signals: signals.slice(0, 24),
      environment: env,
      evidence: {
        constructorAttempts: rtc.constructorAttempts,
        constructorFailures: rtc.constructorFailures,
        operationFailures: rtc.operationFailures,
        peersCreated: rtc.peersCreated,
        candidateTotal: candidateTotal,
        remoteCandidateTotal: remoteCandidateTotal,
        relayObserved: relayObserved,
        turnConfigured: turnConfigured,
        candidateErrors: rtc.candidateErrors,
        iceErrors: (rtc.iceErrors || []).slice(0, 8),
        localDescription: rtc.localDescription,
        remoteDescription: rtc.remoteDescription,
        iceConnectionState: rtc.iceConnectionState,
        connectionState: rtc.connectionState,
        timeouts: rtc.timeouts,
        mediaNoProgress: rtc.mediaNoProgress,
        mediaReceived: !!rtc.mediaReceived,
      },
      lastEvent: rtc.lastEvent,
      lastEventAt: rtc.lastEventAt,
    };
  }

  function addDiagnostic(raw, tab) {
    var diagnosticState = diagnosticStateFor(tab || api.getActiveTab());
    var diagnostics = diagnosticState.diagnostics;
    var requestStats = diagnosticState.stats;
    var requestStarts = diagnosticState.requestStarts;
    var item = normalizeDiagnostic(raw);
    diagnostics.unshift(item);
    if (diagnostics.length > MAX_DIAGNOSTICS) diagnostics.length = MAX_DIAGNOSTICS;
    if (/webrtc|ice candidate|peer connection/i.test(item.event + ' ' + item.source)) {
      diagnosticState.webrtcEvents.unshift(item);
      if (diagnosticState.webrtcEvents.length > 120) diagnosticState.webrtcEvents.length = 120;
    }
    if (/websocket\.frame\.(?:inbound|outbound)/i.test(item.event) || /websocket payload/i.test(item.source)) {
      diagnosticState.websocketTraffic.unshift(item);
      if (diagnosticState.websocketTraffic.length > 120) diagnosticState.websocketTraffic.length = 120;
    }
    var details = item.details || {};
    updateWebRtcState(diagnosticState, item);
    var eventName = item.event.toLowerCase();
    var canonicalEvent = eventName.replace(/[._-]+/g, ' ');
    var requestKey = details.requestId || [item.source, details.method || '', details.url || ''].join('|');
    function setPageTransport(value) {
      if (!value || item.at < requestStats.pageTransportAt) return;
      requestStats.pageTransport = value;
      requestStats.pageTransportAt = item.at;
    }
    function setWebSocketTransport(value) {
      if (!value || item.at < requestStats.websocketTransportAt) return;
      requestStats.websocketTransport = value;
      requestStats.websocketTransportAt = item.at;
    }
    if (/sse replacement/.test(canonicalEvent)) {
      requestStats.sseReplacementAt = Math.max(Number(requestStats.sseReplacementAt) || 0, item.at);
      if (/request selected|stream started/.test(canonicalEvent)) {
        requestStats.sseReplacement = 'Active · HTTP polling';
        if (/request selected/.test(canonicalEvent)) requestStats.sseReplacementRequests += 1;
      } else if (/poll completed/.test(canonicalEvent)) {
        requestStats.sseReplacement = details.done ? 'Complete · HTTP polling' : 'Active · HTTP polling';
        requestStats.sseReplacementPolls += 1;
        requestStats.sseReplacementBytes += Number(details.bytes) || 0;
      } else if (/failed|error|aborted|timeout/.test(canonicalEvent)) {
        requestStats.sseReplacement = 'Failed';
      }
    }
    if (canonicalEvent.indexOf('request start') >= 0) requestStarts[requestKey] = item.at;
    if (canonicalEvent.indexOf('transport ready') >= 0) {
      setPageTransport(details.pageTransport);
      setWebSocketTransport(details.websocketTransport);
    }
    if (canonicalEvent.indexOf('transport changed') >= 0) {
      setPageTransport(details.to || details.selected);
      setWebSocketTransport(details.websocketTransport);
    }
    var requestActivity = /(?:^| )request(?: [a-z]+)* (?:start|complete|failed|error)$/.test(canonicalEvent);
    // A request.start event only identifies a candidate. In fallback mode
    // Wisp can be the first candidate while never opening successfully (for
    // example when a network blocks WebSocket upgrades). Only a completed
    // request is allowed to claim the active page transport; failures are
    // retained as status without falsely reporting that transport as active.
    var requestCompleted = /request complete$/.test(canonicalEvent);
    var requestFailed = /request (?:failed|error)$/.test(canonicalEvent);
    if (/\bwisp\b/.test(canonicalEvent) && requestActivity && requestCompleted) setPageTransport('Wisp');
    if (/\bwisp\b/.test(canonicalEvent) && requestActivity && requestFailed) setPageTransport('Wisp failed');
    if ((/bare/.test(String(item.source).toLowerCase()) || /\bbare\b/.test(canonicalEvent)) && requestActivity && requestCompleted) {
      setPageTransport('Bare HTTP');
    }
    if ((/bare/.test(String(item.source).toLowerCase()) || /\bbare\b/.test(canonicalEvent)) && requestActivity && requestFailed) {
      setPageTransport('Bare HTTP failed');
    }
    if ((/httpbridge/.test(canonicalEvent) || /http bridge/.test(String(item.source).toLowerCase())) && requestActivity && requestCompleted) {
      setPageTransport('HTTP bridge');
    }
    if ((/httpbridge/.test(canonicalEvent) || /http bridge/.test(String(item.source).toLowerCase())) && requestActivity && requestFailed) {
      setPageTransport('HTTP bridge failed');
    }
    if (canonicalEvent.indexOf('request complete') >= 0) {
      requestStats.completed += 1;
      var measuredLatency = Number(details.latency || details.durationMs || (requestStarts[requestKey] ? item.at - requestStarts[requestKey] : 0));
      if (measuredLatency > 0) requestStats.latencyTotal += measuredLatency;
      delete requestStarts[requestKey];
      requestStats.lastStatus = details.status || 'OK';
    }
    if (/request failed|request error|transport failed|navigation failed/.test(canonicalEvent)) {
      requestStats.failed += 1;
      requestStats.lastStatus = details.status || 'Error';
    }
    var websocketEvent = /websocket|socket|event stream/.test(canonicalEvent);
    if (websocketEvent) {
      var routeLabel = details.websocketMode || details.websocketTransport || details.selected;
      if (routeLabel) setWebSocketTransport(/heartbeat/i.test(String(routeLabel)) ? 'Heartbeat stream (polling fallback)' : (/poll/i.test(String(routeLabel)) ? 'HTTP polling' : (/sse/i.test(String(routeLabel)) ? 'SSE bridge' : (/http/i.test(String(routeLabel)) ? 'HTTP bridge' : String(routeLabel)))));
      if (details.mode === 'heartbeat') setWebSocketTransport('Heartbeat stream');
      if (/event stream opened/.test(canonicalEvent) && details.contentType) {
        setWebSocketTransport(/application\/octet-stream/i.test(details.contentType) ? 'Octet-stream heartbeat' : (/text\/event-stream/i.test(details.contentType) ? 'SSE stream' : String(details.contentType)));
      }
      if (/poll start|poll event/.test(canonicalEvent)) setWebSocketTransport('HTTP polling');
      // Route setup and the SSE reader are only connection attempts. The
      // upstream open/message events are the first proof that the bridged
      // WebSocket is actually usable.
      if (/upstream open|upstream message/.test(canonicalEvent) || (/poll event/.test(canonicalEvent) && /^(open|message)$/i.test(String(details.event || '')))) requestStats.websocket = 'Connected';
      else if (/upstream close|close complete|disconnect/.test(canonicalEvent) || (/event stream ended/.test(canonicalEvent) && details.aborted && !details.openTimedOut)) requestStats.websocket = 'Closed';
      else if (/fail|error|rejected|timeout/.test(canonicalEvent) || (/event stream ended/.test(canonicalEvent) && (!details.aborted || details.openTimedOut))) requestStats.websocket = 'Error';
      else if (/poll start/.test(canonicalEvent)) requestStats.websocket = details.previouslyOpened ? 'Connected' : 'Connecting';
      else if (/route|open start|open response|open accepted|events start|event stream opened|send start/.test(canonicalEvent)) requestStats.websocket = 'Connecting';
    }
    var panel = document.getElementById('nexus-diagnostics');
    if (panel && panel.classList.contains('open')) renderDiagnostics();
  }

  function readableEvent(value) {
    return String(value || 'Activity').replace(/[._-]+/g, ' ').replace(/\b\w/g, function (char) { return char.toUpperCase(); });
  }

  function compactTransportLabel(pageTransport, websocketTransport) {
    var page = /^bare/i.test(pageTransport) ? 'Bare' : (/^wisp/i.test(pageTransport) ? 'Wisp' : (/http/i.test(pageTransport) ? 'HTTP' : pageTransport));
    var socket = /heartbeat|octet/i.test(websocketTransport) ? 'Heartbeat' : (/poll/i.test(websocketTransport) ? 'Polling' : (/sse/i.test(websocketTransport) ? 'SSE' : (/http/i.test(websocketTransport) ? 'HTTP WS' : (/wisp/i.test(websocketTransport) ? 'Wisp' : websocketTransport))));
    return page === socket ? page : page + ' + ' + socket;
  }

  function isTransportDiagnostic(item) {
    var event = String(item && item.event || '').toLowerCase().replace(/[._-]+/g, ' ');
    var source = String(item && item.source || '').toLowerCase();
    // Payload frames have their own high-volume timeline. Keep them out of
    // the compact transport-change list so connection changes remain useful.
    if (/websocket frame/.test(event) || /websocket payload/.test(source)) return false;
    if (/transport changed|transport ready|transport route|transport active|transport negotiation|transport unavailable|startup phase|service worker (?:registration|active|control)/.test(event)) return true;
    if (/sse replacement|sse proxy/.test(event)) return true;
    if (/websocket|socket|event stream/.test(event)) return true;
    if (/webrtc|ice candidate|peer connection/.test(event) || /webrtc/.test(source)) return true;
    if (/^(?:constructed|init|meta)\b/.test(event)) return true;
    if (/fallback|switched|recovered|retry cooldown/.test(event) && /hybrid|transport/.test(source)) return true;
    return false;
  }

  function renderDiagnosticTimeline(element, items, emptyText) {
    if (!element) return;
    if (!items.length) {
      element.innerHTML = '<div class="nexus-empty">' + escapeHtml(emptyText) + '</div>';
      return;
    }
    element.innerHTML = items.slice(0, 40).map(function (item) {
      var details = item.details || {};
      var event = String(item.event || '').toLowerCase();
      var supporting;
      if (/sse replacement|sse proxy/.test(event)) {
        if (/request selected/.test(event)) supporting = 'SSE response selected · delivered through HTTP long polling';
        else if (/poll completed/.test(event)) supporting = [details.state || (details.done ? 'done' : 'waiting'), details.chunks == null ? '' : details.chunks + ' chunks', details.bytes == null ? '' : details.bytes + ' B'].filter(Boolean).join(' · ');
        else if (/stream started/.test(event)) supporting = 'HTTP polling stream started' + (details.endpoint ? ' · ' + shortUrl(details.endpoint) : '');
        else if (/failed|error|timeout/.test(event)) supporting = details.error || details.message || 'SSE replacement failed';
        else supporting = details.reason || item.source;
      } else if (/webrtc|ice candidate|peer connection/.test(event)) {
        var candidate = details.candidate || {};
        var pair = details.selectedPair || {};
        var local = pair.localCandidate || {};
        var remote = pair.remoteCandidate || {};
        if (/candidate error/.test(event)) supporting = details.errorText || ('ICE error ' + (details.errorCode || 'unknown'));
        else if (/ice candidate/.test(event) && !/gathering complete/.test(event)) supporting = [candidate.candidateType || 'candidate', candidate.protocol || '?', candidate.port || ''].filter(Boolean).join(' · ');
        else if (/stats/.test(event)) supporting = 'in ' + (Number(details.bytesReceived) || 0) + ' B · out ' + (Number(details.bytesSent) || 0) + ' B' + (local.type || remote.type ? ' · ' + (local.type || '?') + '/' + (remote.type || '?') : '');
        else if (/statechange|timeout|no progress/.test(event)) supporting = [details.connectionState, details.iceConnectionState, details.signalingState].filter(Boolean).join(' · ') || details.reason || item.source;
        else if (/peer created/.test(event)) supporting = (details.config && details.config.iceTransportPolicy ? 'policy ' + details.config.iceTransportPolicy : '') + (details.peerId ? ' · ' + details.peerId : '');
        else supporting = details.reason || details.peerId || item.source;
      } else {
        supporting = /startup phase/.test(event) ? ('Phase: ' + (details.phase || 'unknown')) :
          (/transport negotiation|service worker control|transport unavailable|transport failed/.test(event) ? (details.message || details.phase || details.mode || item.source) :
          (details.url ? shortUrl(details.url) : (details.from && details.to ? details.from + ' → ' + details.to : (details.to || details.selected || (details.status ? 'Status ' + details.status : item.source)))));
      }
      return '<article class="' + escapeHtml(item.level) + '"><i></i><div><strong>' + escapeHtml(readableEvent(item.event)) + '</strong><small>' + escapeHtml(supporting) + '</small></div><time>' + new Date(item.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + '</time></article>';
    }).join('');
  }

  function renderWebSocketTraffic(element, items, emptyText) {
    if (!element) return;
    if (!items.length) {
      element.innerHTML = '<div class="nexus-empty">' + escapeHtml(emptyText) + '</div>';
      return;
    }
    element.innerHTML = items.slice(0, 120).map(function (item) {
      var details = item.details || {};
      var direction = String(details.direction || 'lifecycle').toLowerCase();
      var frameClass = direction === 'outbound' ? 'websocket-frame-outbound' : (direction === 'inbound' ? 'websocket-frame-inbound' : 'websocket-frame-lifecycle');
      var label = direction === 'outbound' ? '→ outbound' : (direction === 'inbound' ? '← inbound' : 'lifecycle');
      var content = '';
      if (item.event === 'websocket.open') content = 'opened' + (details.protocol ? '\nprotocol: ' + details.protocol : '');
      else if (item.event === 'websocket.close') content = 'closed ' + (details.code == null ? '—' : details.code) + (details.reason ? '\n' + details.reason : '');
      else if (item.event === 'websocket.error') content = 'transport error';
      else if (details.encoding === 'text') content = details.payload == null ? '' : String(details.payload);
      else if (details.encoding === 'base64') content = details.payloadBase64 ? '[base64]\n' + details.payloadBase64 : '[binary payload not captured]';
      else if (details.payloadAvailable === false) content = '[payload unavailable]';
      else content = '[no frame payload]';
      if (details.truncated) content += '\n… truncated after ' + (details.capturedBytes || 0) + ' of ' + (details.bytes || 0) + ' bytes';
      var metadata = [shortUrl(details.url || ''), (details.bytes == null ? '—' : details.bytes + ' B'), details.socketId || ''].filter(Boolean).join(' · ');
      return '<article class="' + escapeHtml(item.level) + ' ' + frameClass + '"><i></i><div><strong>' + escapeHtml(label + ' · ' + (details.type || readableEvent(item.event))) + '</strong><small>' + escapeHtml(metadata) + '</small><pre>' + escapeHtml(content) + '</pre></div><time>' + new Date(item.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + '</time></article>';
    }).join('');
  }

  function renderDiagnostics() {
    var activeTab = api.getActiveTab();
    var diagnosticState = diagnosticStateFor(activeTab);
    var diagnostics = diagnosticState.diagnostics;
    var requestStats = diagnosticState.stats;
    var rtc = diagnosticState.webrtc;
    var requestDiagnostics = diagnostics.filter(function (item) { return !isTransportDiagnostic(item); });
    var transportDiagnostics = diagnostics.filter(isTransportDiagnostic);
    var websocketTraffic = diagnosticState.websocketTraffic || [];
    var state = api.getTransportState();
    var pageTransport = requestStats.pageTransport || (state.httpBridge ? (state.webSocketsOnly ? (state.wispFirst ? 'Wisp (preferred)' : 'Bare HTTP (preferred)') : 'HTTP bridge') : 'Wisp');
    var wsTransport = requestStats.websocketTransport || (state.longPollWebSockets ? 'HTTP long polling' : (state.httpBridge ? (state.sseWebSockets ? 'SSE bridge' : 'HTTP bridge') : 'Wisp'));
    var sseReplacement = requestStats.sseReplacement;
    if (state.sseReplacement && sseReplacement === 'Disabled') sseReplacement = 'Enabled · waiting';
    var compactTransport = compactTransportLabel(pageTransport, wsTransport);
    var tabLabelEl = document.getElementById('nexus-diag-tab');
    if (tabLabelEl) tabLabelEl.textContent = activeTab ? (activeTab.title || shortUrl(activeTab.url) || 'New tab') : 'Current tab';
    var trigger = document.getElementById('nexus-diagnostics-button');
    var triggerLabel = document.getElementById('nexus-diagnostics-label');
    if (triggerLabel) triggerLabel.textContent = compactTransport;
    if (trigger) {
      trigger.title = 'Open diagnostics — Pages: ' + pageTransport + '; WebSockets: ' + wsTransport;
      trigger.setAttribute('aria-label', trigger.title);
    }
    var settingsTransport = document.getElementById('nexus-settings-transport');
    if (settingsTransport) settingsTransport.textContent = 'Pages: ' + pageTransport + ' · WebSockets: ' + wsTransport;
    var http = document.getElementById('nexus-diag-http'); if (http) http.textContent = pageTransport;
    var sse = document.getElementById('nexus-diag-sse'); if (sse) sse.textContent = sseReplacement;
    var ws = document.getElementById('nexus-diag-ws'); if (ws) ws.textContent = requestStats.websocket === 'Idle' ? wsTransport : wsTransport + ' · ' + requestStats.websocket;
    var rtcStateLabel = webRtcStatusLabel(rtc);
    var rtcStatus = 'Monitor starting';
    if (rtcStateLabel === 'unavailable') rtcStatus = 'Unavailable';
    else if (rtcStateLabel === 'issue-detected') rtcStatus = 'Issue detected';
    else if (rtcStateLabel === 'recovered') rtcStatus = 'Recovered';
    else if (rtcStateLabel === 'media-flowing') rtcStatus = 'Media flowing';
    else if (rtcStateLabel === 'connected-no-media') rtcStatus = 'Connected · no media';
    else if (rtcStateLabel === 'negotiating') rtcStatus = 'Negotiating';
    else if (rtcStateLabel === 'monitor-failed') rtcStatus = 'Monitor failed';
    else if (rtcStateLabel === 'available-not-used') rtcStatus = 'Available · not used';
    else if (rtcStateLabel === 'available-monitor-pending') rtcStatus = 'Available · monitor pending';
    else if (rtcStateLabel === 'monitor-injected') rtcStatus = 'Monitor injected';
    var rtcEl = document.getElementById('nexus-diag-webrtc'); if (rtcEl) rtcEl.textContent = rtcStatus;
    var iceEl = document.getElementById('nexus-diag-ice');
    if (iceEl) {
      var pair = rtc.selectedPair;
      var path = pair && pair.localCandidate && pair.remoteCandidate ? String(pair.localCandidate.type || '?') + '/' + String(pair.remoteCandidate.type || '?') : 'No selected pair';
      iceEl.textContent = String(rtc.iceConnectionState || '—') + ' · ' + path;
    }
    var status = document.getElementById('nexus-diag-status'); if (status) status.textContent = String(requestStats.lastStatus);
    var latency = document.getElementById('nexus-diag-latency');
    if (latency) latency.textContent = requestStats.completed && requestStats.latencyTotal ? Math.round(requestStats.latencyTotal / requestStats.completed) + ' ms' : '—';
    var complete = document.getElementById('nexus-diag-complete'); if (complete) complete.textContent = String(requestStats.completed);
    var failed = document.getElementById('nexus-diag-failed'); if (failed) failed.textContent = String(requestStats.failed);
    var requestCount = document.getElementById('nexus-diag-request-count'); if (requestCount) requestCount.textContent = String(requestDiagnostics.length);
    var transportCount = document.getElementById('nexus-diag-transport-count'); if (transportCount) transportCount.textContent = String(transportDiagnostics.length);
    var websocketTrafficCount = document.getElementById('nexus-diag-ws-traffic-count'); if (websocketTrafficCount) websocketTrafficCount.textContent = String(websocketTraffic.length);
    var rtcCount = document.getElementById('nexus-diag-webrtc-count'); if (rtcCount) rtcCount.textContent = String(transportDiagnostics.filter(function (item) { return /webrtc|ice candidate|peer connection/i.test(String(item.event || '') + ' ' + String(item.source || '')); }).length);
    var rtcSummary = document.getElementById('nexus-webrtc-summary');
    if (rtcSummary) {
      var candidateTotal = Object.keys(rtc.candidateCounts).reduce(function (sum, key) { return sum + (Number(rtc.candidateCounts[key]) || 0); }, 0);
      var protocolText = Object.keys(rtc.protocolCounts).filter(function (key) { return rtc.protocolCounts[key] > 0; }).map(function (key) { return key + ' ' + rtc.protocolCounts[key]; }).join(' · ') || 'none';
      if (rtc.peersCreated) {
        rtcSummary.textContent = rtcStatus + ' · ' + rtc.peersCreated + ' peer' + (rtc.peersCreated === 1 ? '' : 's') + ' · ' + candidateTotal + ' ICE candidates · ' + protocolText;
      } else if (rtc.support === 'unavailable') {
        rtcSummary.textContent = 'WebRTC is unavailable in the proxied page context.';
      } else if (rtc.hook === 'failed') {
        rtcSummary.textContent = 'WebRTC exists, but the diagnostic monitor could not be installed.';
      } else if (rtc.support === 'available' && rtc.hook === 'installed') {
        rtcSummary.textContent = 'WebRTC is available; the page has not created a peer connection yet.';
      } else if (rtc.support === 'available') {
        rtcSummary.textContent = 'WebRTC is available; waiting for the monitor hook to finish.';
      } else if (rtc.monitorInjected) {
        rtcSummary.textContent = 'WebRTC monitor injected; waiting for capability information.';
      } else {
        rtcSummary.textContent = 'WebRTC monitor has not initialized yet (startup may still be in progress).';
      }
    }
    var rtcDetails = document.getElementById('nexus-webrtc-details');
    if (rtcDetails) rtcDetails.textContent = JSON.stringify(webRtcReport(rtc), null, 2);
    var prevention = webRtcPreventionReport(rtc);
    var preventionStatus = document.getElementById('nexus-webrtc-prevention-status');
    if (preventionStatus) {
      var preventionLabel = {
        blocked: 'Blocked or rejected',
        'likely-network-block': 'Likely network or ICE block',
        'possible-interception': 'Possible API interception',
        'policy-limited': 'Limited by page policy',
        'negotiation-rejected': 'Negotiation rejected',
        'monitor-failed': 'Monitor unavailable',
        'not-blocked': 'No block observed',
        negotiating: 'Attempt in progress',
        recovered: 'Recovered after failure',
        'not-observed': 'No attempt observed',
      }[prevention.status] || 'Inconclusive';
      preventionStatus.textContent = preventionLabel;
      preventionStatus.className = 'nexus-webrtc-prevention-status ' + prevention.status;
    }
    var preventionSummary = document.getElementById('nexus-webrtc-prevention-summary');
    if (preventionSummary) preventionSummary.textContent = prevention.headline + ' Confidence: ' + prevention.confidence + '. Mechanism: ' + prevention.mechanism + '.';
    var preventionEvidence = document.getElementById('nexus-webrtc-prevention-evidence');
    if (preventionEvidence) {
      preventionEvidence.textContent = 'Signals\n' + prevention.signals.map(function (signal, index) { return (index + 1) + '. ' + signal; }).join('\n') + '\n\nNext check\n' + prevention.nextCheck;
    }
    var preventionDetails = document.getElementById('nexus-webrtc-prevention-details');
    if (preventionDetails) preventionDetails.textContent = JSON.stringify(prevention, null, 2);
    var preventionCount = document.getElementById('nexus-diag-webrtc-block-count');
    if (preventionCount) preventionCount.textContent = String(prevention.signals.length);
    var health = document.getElementById('nexus-health');
    if (health) {
      var rtcBad = prevention.status === 'blocked' || prevention.status === 'likely-network-block' || prevention.status === 'negotiation-rejected' || prevention.status === 'monitor-failed' || rtc.timeouts > 0 || rtc.mediaNoProgress > 0 || rtc.candidateErrors > 0 || rtc.failedPeers > 0;
      var bad = (requestStats.failed > 0 && requestStats.failed >= Math.max(2, requestStats.completed / 4)) || rtcBad;
      health.classList.toggle('bad', bad);
      health.querySelector('b').textContent = bad ? 'Issues detected' : (diagnostics.length ? 'Connection active' : 'Ready');
      health.querySelector('small').textContent = bad ? (rtcBad ? 'WebRTC has a timeout, ICE error, or no-media condition' : 'Open the recent activity list for details') : pageTransport + ' · ' + wsTransport + ' for WebSockets';
    }
    var timeline = document.getElementById('nexus-diagnostic-timeline');
    var transportTimeline = document.getElementById('nexus-transport-timeline');
    var websocketTrafficTimeline = document.getElementById('nexus-websocket-traffic-timeline');
    renderDiagnosticTimeline(timeline, requestDiagnostics, 'No request activity yet.');
    renderDiagnosticTimeline(transportTimeline, transportDiagnostics, 'No transport changes yet.');
    renderWebSocketTraffic(websocketTrafficTimeline, websocketTraffic, 'Enable WebSocket payload diagnostics in Advanced settings.');
  }

  function copyDiagnosticReport() {
    var diagnosticState = diagnosticStateFor(api.getActiveTab());
    var events = diagnosticState.diagnostics;
    function latestEvent(name) {
      for (var i = 0; i < events.length; i++) if (events[i].event === name) return events[i];
      return null;
    }
    var latestPhase = latestEvent('startup-phase');
    var navigationStart = latestEvent('navigation-start');
    var frameCreated = latestEvent('navigation-frame-created') || (function () {
      for (var i = 0; i < events.length; i++) {
        if (events[i].event === 'startup-phase' && events[i].details && events[i].details.phase === 'proxied-frame-created') return events[i];
      }
      return null;
    })();
    var documentReady = latestEvent('navigation-document-ready');
    var frameLoaded = latestEvent('navigation-frame-loaded');
    var navigationStall = latestEvent('navigation-stalled');
    var navigationStartedAt = navigationStart ? navigationStart.at : 0;
    function belongsToCurrentNavigation(event) {
      return !!event && (!navigationStartedAt || event.at >= navigationStartedAt);
    }
    if (!belongsToCurrentNavigation(documentReady)) documentReady = null;
    if (!belongsToCurrentNavigation(frameLoaded)) frameLoaded = null;
    if (!belongsToCurrentNavigation(navigationStall)) navigationStall = null;
    var frameReadyOrLoaded = [documentReady, frameLoaded].filter(Boolean).sort(function (a, b) { return b.at - a.at; })[0] || null;
    var latestNavigationOutcome = [documentReady, frameLoaded, navigationStall].filter(Boolean).sort(function (a, b) { return b.at - a.at; })[0] || null;
    var lastEvent = events.length ? events[0] : null;
    var now = Date.now();
    var report = {
      reportVersion: 7,
      generatedAt: new Date().toISOString(),
      page: api.getActiveTab() ? api.getActiveTab().url : '',
      transport: api.getTransportState(),
      startup: {
        phase: latestPhase && latestPhase.details ? latestPhase.details.phase || '' : '',
        phaseAt: latestPhase ? latestPhase.at : 0,
        phaseAgeMs: latestPhase ? Math.max(0, now - latestPhase.at) : null,
        navigationStartedAt: navigationStart ? navigationStart.at : 0,
        navigationAgeMs: navigationStart ? Math.max(0, now - navigationStart.at) : null,
        navigationStalledAt: navigationStall ? navigationStall.at : 0,
        frameDocumentReadyAt: documentReady ? documentReady.at : 0,
        frameCreatedAt: frameCreated ? frameCreated.at : 0,
        frameLoadedAt: frameLoaded ? frameLoaded.at : 0,
        frame: {
          requestedUrl: frameCreated && frameCreated.details ? frameCreated.details.url || '' : '',
          frameUrl: frameReadyOrLoaded && frameReadyOrLoaded.details ? frameReadyOrLoaded.details.frameUrl || '' : (navigationStall && navigationStall.details ? navigationStall.details.frameUrl || '' : ''),
          readyState: frameReadyOrLoaded && frameReadyOrLoaded.details ? frameReadyOrLoaded.details.readyState || '' : (navigationStall && navigationStall.details ? navigationStall.details.readyState || '' : ''),
          elapsedMs: frameReadyOrLoaded && frameReadyOrLoaded.details ? frameReadyOrLoaded.details.elapsedMs : (navigationStall && navigationStall.details ? navigationStall.details.elapsedMs : null),
        },
        status: latestNavigationOutcome && latestNavigationOutcome.event === 'navigation-stalled'
          ? (latestNavigationOutcome.details && latestNavigationOutcome.details.status || 'Still loading')
          : latestNavigationOutcome ? (latestNavigationOutcome.event === 'navigation-document-ready' ? 'Document ready' : 'Loaded')
            : (latestPhase && latestPhase.details && latestPhase.details.phase ? latestPhase.details.phase : '—'),
        lastEvent: lastEvent ? lastEvent.event : '—',
        lastEventAt: lastEvent ? lastEvent.at : 0,
      },
      stats: diagnosticState.stats,
      webrtc: webRtcReport(diagnosticState.webrtc),
      webrtcPrevention: webRtcPreventionReport(diagnosticState.webrtc),
      webrtcEvents: diagnosticState.webrtcEvents.slice(0, 120),
      websocketTraffic: diagnosticState.websocketTraffic.slice(0, 120),
      events: events.slice(0, 160),
    };
    var text = JSON.stringify(report, null, 2);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { emitStatus('Diagnostic report copied'); }, function () { fallbackCopy(text); });
    } else fallbackCopy(text);
  }

  function fallbackCopy(text) {
    var area = document.createElement('textarea'); area.value = text; document.body.appendChild(area); area.select();
    try { document.execCommand('copy'); emitStatus('Diagnostic report copied'); } catch (_) { emitStatus('Could not copy report'); }
    area.remove();
  }

  function installEventListeners() {
    window.addEventListener('message', function (event) {
      var data = event.data || {};
      var eventTab = api.getTabForSource(event.source);
      if (data.type === 'nexus-adblocked') handleAdBlocked(data, event.source);
      if (data.type === 'nexus-diagnostic') addDiagnostic(data, eventTab);
      if (data.type === 'nexus-audio') {
        if (eventTab) renderAudio(eventTab);
      }
      if (data.type === 'nexus-nav') {
        if (eventTab) { enhanceTab(eventTab); updateTabAppearance(eventTab); }
        scheduleSave(); renderTabManager(); updateAdUi();
      }
      if (data.type === 'nexus-error') addDiagnostic({ event: 'page-error', level: 'error', source: 'Embed', details: { message: data.message || 'Unknown error' } }, eventTab);
    });
    if ('BroadcastChannel' in window) {
      try {
        var channel = new BroadcastChannel('nexus-diagnostics');
        channel.onmessage = function (event) {
          var data = event.data || {};
          if (data.type === 'nexus-adblocked') handleAdBlocked(data, null);
          else addDiagnostic(data, diagnosticTabForData(data));
        };
        window.__nexusDiagnosticsChannel = channel;
      } catch (_) {}
    }
    document.addEventListener('keydown', function (event) {
      var mod = event.metaKey || event.ctrlKey;
      if (mod && !event.shiftKey && event.key.toLowerCase() === 't') { event.preventDefault(); api.createTab(); }
      else if (mod && !event.shiftKey && event.key.toLowerCase() === 'w') { event.preventDefault(); closeEnhancedTab(api.getActiveTab(), false); }
      else if (mod && event.shiftKey && event.key.toLowerCase() === 't') { event.preventDefault(); reopenClosedTab(); }
      else if (event.ctrlKey && event.key === 'Tab') {
        event.preventDefault();
        var tabs = api.getTabs(); var index = tabs.indexOf(api.getActiveTab()); var direction = event.shiftKey ? -1 : 1;
        api.activateTab(tabs[(index + direction + tabs.length) % tabs.length]);
      }
    }, true);
    window.addEventListener('nexus-tab-change', function () {
      renderDiagnostics();
      renderTabManager();
      updateAdUi();
    });
    window.addEventListener('beforeunload', function () { writeJson(SESSION_KEY, serializeSession()); });
  }

  injectUi();
  installLibraryTools();
  installEventListeners();
  enhanceAllTabs();
  var tabObserver = new MutationObserver(function () { enhanceAllTabs(); renderTabManager(); scheduleSave(); });
  var tabList = document.getElementById('tab-list');
  try {
    if (tabList && tabList.nodeType === 1) tabObserver.observe(tabList, { childList: true });
  } catch (_) {
    // A browser extension can expose a cross-realm wrapper for this element.
    // Tab creation still calls enhanceAllTabs directly, so observation is an
    // optional convenience and must never interrupt Nexus startup.
  }
  setTimeout(restoreSession, 80);
  updateAdUi();
  renderDiagnostics();
})();
