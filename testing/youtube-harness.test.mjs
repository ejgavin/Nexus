import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const html = readFileSync(new URL('./youtube-playback-browser.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('./youtube-playback-harness.js', import.meta.url), 'utf8');
const worker = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
function setup() {
  const elements = new Map();
  for (const id of ['player','start','stop','status','events','runtime','controls','video','playback','protocol']) elements.set(id, {
    textContent: '', value: 'https://www.youtube.com/watch?v=VI0NDsh2b8k', handlers: {}, contentWindow: {},
    addEventListener(name, fn) { this.handlers[name] = fn; },
    removeAttribute(name) { delete this[name]; },
  });
  const handlers = {}, timers = [];
  const scope = { document: { getElementById: id => elements.get(id) }, location: { origin: 'https://nexus.test', protocol: 'https:' },
    URL, Date, setTimeout(fn) { timers.push(fn); return timers.length; }, clearTimeout() {},
    setInterval(fn) { scope.sample = fn; return 1; }, clearInterval() {},
    window: { addEventListener(name, fn) { handlers[name] = fn; } },
    BroadcastChannel: class { constructor() { scope.channel = this; } close() {} } };
  vm.runInNewContext(script, scope);
  return { elements, scope, handlers, timers, start() { elements.get('controls').handlers.submit({ preventDefault() {} }); } };
}
test('harness renders controls without starting an embed or requiring BroadcastChannel', () => {
  assert.match(html, /Ready — press Start/);
  assert.match(html, /<iframe id="player"(?![^>]*src=)/);
  assert.equal(setup().elements.get('player').src, undefined);
});
test('Start loads isolated playback; Stop unloads and allows retry', () => {
  const t = setup(); t.start();
  assert.match(t.elements.get('player').src, /^\/embed\.html\?.*proxyobfuscate=0.*adblock=0/);
  assert.equal(t.elements.get('start').disabled, true);
  t.elements.get('stop').handlers.click();
  assert.equal(t.elements.get('player').src, undefined);
  assert.equal(t.elements.get('start').disabled, false);
  t.start(); assert.ok(t.elements.get('player').src);
});
test('rejects non-YouTube destinations and file origin', () => {
  const t = setup(); t.elements.get('video').value = 'https://youtube.com.attacker.test/watch?v=x'; t.start();
  assert.equal(t.elements.get('player').src, undefined);
  t.elements.get('video').value = 'https://www.youtube.com/watch?v=x'; t.scope.location.protocol = 'file:'; t.start();
  assert.equal(t.elements.get('player').src, undefined);
});
test('diagnostics are bounded and omit URLs, tokens and response bodies', () => {
  const t = setup(); t.start();
  for (let i = 0; i < 100; i++) t.scope.channel.onmessage({ data: { event: 'media.playing', details: { currentTime: i, url: 'secret', token: 'secret', body: 'secret' } } });
  t.timers[1]();
  const events = JSON.parse(t.elements.get('events').textContent);
  assert.equal(events.length, 80); assert.equal(events[0].details.currentTime, 99);
  assert.equal(t.elements.get('events').textContent.includes('secret'), false);
});
test('test pages and scripts bypass proxy routing, not externally hosted lookalikes', () => {
  const scope = { self: { location: { origin: 'https://nexus.test' } }, _pref: '/math/_nexus-v129/' };
  vm.runInNewContext(worker.slice(worker.indexOf('function isAppShellRequest('), worker.indexOf('// The page-side Scramjet')), scope);
  for (const path of ['/testing/youtube-playback-browser.html','/testing/youtube-playback-harness.js','/proxy-user-agent.mjs']) {
    assert.equal(scope.isAppShellRequest({}, new URL('https://nexus.test' + path)), true);
    assert.equal(scope.isAppShellRequest({}, new URL('https://other.test' + path)), false);
  }
  assert.equal(scope.isAppShellRequest({}, new URL('https://nexus.test/math/_nexus-v129/https%3A%2F%2Fexample.com%2Ftesting%2F')), false);
});
test('download events never claim playback; only advancing video time passes the test', () => {
  const t = setup(); t.start();
  t.scope.channel.onmessage({ data: { event: 'media.body.complete', details: { bytes: 1000 } } });
  assert.match(t.elements.get('status').textContent, /not yet been confirmed/);
  const video = { duration: 200, currentTime: 44, paused: false, readyState: 4 };
  t.elements.get('player').contentDocument = { querySelectorAll: name => name === 'video' ? [video] : [] };
  t.scope.sample(); t.scope.sample();
  assert.match(t.elements.get('playback').textContent, /not advancing/);
  assert.doesNotMatch(t.elements.get('status').textContent, /beyond 60/);
  video.currentTime = 61; t.scope.sample();
  assert.match(t.elements.get('status').textContent, /advancing beyond 60/);
});
test('critical protocol events survive a burst of media download events', () => {
  const t = setup(); t.start();
  t.scope.channel.onmessage({ data: { event: 'youtube.ump.protection-status', details: { status: 3 } } });
  for (let i = 0; i < 100; i++) t.scope.channel.onmessage({ data: { event: 'media.body.complete', details: { bytes: i } } });
  assert.equal(JSON.parse(t.elements.get('protocol').textContent)[0].details.status, 3);
});
