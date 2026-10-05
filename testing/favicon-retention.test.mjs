import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../nexus-enhancements.js', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
function functionSource(text, name) {
  const start = text.indexOf('  function ' + name + '(');
  const end = text.indexOf('\n  function ', start + 10);
  return text.slice(start, end);
}
function element() {
  const classes = new Set();
  return { textContent: '', classList: { contains: name => classes.has(name), add: name => classes.add(name), remove: name => classes.delete(name) }, appendChild(image) { this.image = image; } };
}
function faviconFixture() {
  const images = [];
  let clock = 0;
  const context = vm.createContext({ Map, Date: { now: () => clock }, faviconFailures: new Map(), initials: tab => tab.title.slice(0, 2), shortUrl: value => value,
    document: { createElement() { const image = {}; images.push(image); return image; } } });
  vm.runInContext(functionSource(source, 'renderFavicon'), context);
  return { context, images, render: context.renderFavicon, tick: ms => { clock += ms; } };
}
test('1000 updates and changing titles retain a single favicon request', () => {
  const f = faviconFixture(), el = element(), tab = { favicon: '/math/logo.svg', title: 'Song', url: 'https://site.test/' };
  f.render(el, tab);
  for (let i = 0; i < 1000; i++) f.render(el, { ...tab, title: String(i) });
  assert.equal(f.images.length, 1);
  f.images[0].onload();
  f.render(el, { ...tab, title: 'Other song' });
  assert.equal(el.image, f.images[0]);
  assert.equal(f.images.length, 1);
});
test('failed favicon backs off across recreated rows, then permits a fresh attempt', () => {
  const f = faviconFixture(), tab = { favicon: '/math/wrong.svg', title: 'Song' };
  f.render(element(), tab); f.images[0].onerror();
  for (let i = 0; i < 1000; i++) f.render(element(), tab);
  assert.equal(f.images.length, 1);
  f.tick(60000); f.render(element(), tab);
  assert.equal(f.images.length, 2);
});
test('stale image callbacks cannot replace a newer favicon and failure cache is bounded', () => {
  const f = faviconFixture(), el = element();
  f.render(el, { favicon: '/old', title: 'Old' });
  f.render(el, { favicon: '/new', title: 'New' });
  f.images[1].onload(); f.images[0].onerror();
  assert.equal(el.image, f.images[1]); assert.equal(el.classList.contains('has-image'), true);
  for (let i = 0; i < 100; i++) { f.render(element(), { favicon: '/failed/' + i, title: 'Bad' }); f.images.at(-1).onerror(); }
  assert.equal(f.context.faviconFailures.size, 64);
});
test('hidden tab manager never builds rows; unchanged visible model is not rebuilt', () => {
  let clears = 0, open = false;
  const list = { set innerHTML(value) { clears++; }, appendChild() {} };
  const context = vm.createContext({ tabManagerSignature: '', groups: [], api: { getActiveTab: () => null, getTabs: () => [] },
    document: { getElementById: id => id === 'nexus-tab-manager-list' ? list : id === 'nexus-tab-drawer' ? { classList: { contains: () => open } } : { value: '' } } });
  vm.runInContext(functionSource(source, 'renderTabManager'), context);
  for (let i = 0; i < 1000; i++) context.renderTabManager();
  assert.equal(clears, 0);
  open = true; context.renderTabManager(); const first = clears;
  for (let i = 0; i < 1000; i++) context.renderTabManager();
  assert.equal(clears, first);
});
test('audio scanning reports only playback or mute changes, not every DOM mutation', () => {
  const start = html.indexOf('    var lastAudioState =');
  const end = html.indexOf('    var audioScanQueued', start);
  const messages = [], audio = { paused: false, ended: false, muted: false };
  const context = vm.createContext({ audioMedia: [audio], window: { parent: { postMessage: data => messages.push(data) } } });
  vm.runInContext(html.slice(start, end), context);
  for (let i = 0; i < 1000; i++) context.reportAudio();
  assert.equal(messages.length, 1);
  audio.muted = true; context.reportAudio();
  audio.paused = true; context.reportAudio();
  assert.equal(messages.length, 3);
  assert.equal(messages[2].playing, false);
});
test('favicon extraction uses the DOM resolved href rather than the raw SPA-relative attribute', () => {
  assert.match(html, /normalizeFaviconUrl\(candidates\[0\]\.href \|\| candidates\[0\]\.getAttribute\('href'\)/);
});
