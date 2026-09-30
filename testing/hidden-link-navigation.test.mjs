import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const helper = source.slice(source.indexOf('  function newTabGuardHandler('), source.indexOf('  function popupSubmitHandler('));
function fixture() {
  const attrs = new Map([['data-nexus-destination', 'https://site.test/settings']]);
  const listeners = new Set(), timers = new Set(), navigations = [];
  const view = {
    addEventListener: (type, callback) => listeners.add(callback),
    removeEventListener: (type, callback) => listeners.delete(callback),
  };
  const doc = { defaultView: view };
  const link = { ownerDocument: doc,
    getAttribute: key => attrs.get('scramjet-attr-' + key) ?? attrs.get(key) ?? null,
    // Model Scramjet's setter: passing a proxy path here would wrongly wrap it.
    setAttribute: (key, value) => { attrs.set('scramjet-attr-' + key, value); attrs.set(key, '/math/' + encodeURIComponent(new URL(value, 'https://site.test/').href)); },
    removeAttribute: key => { attrs.delete('scramjet-attr-' + key); attrs.delete(key); } };
  const context = vm.createContext({
    destinationDispatchLinks: new WeakSet(),
    Element: { prototype: { setAttribute: function (key, value) { attrs.set(key, value); } } },
    popupLinkFromTarget: () => link, popupEventWasHandled: () => false,
    hiddenLinkDestination: () => attrs.get('data-nexus-destination'),
    resolveLinkDestination: () => '', isRestrictionActive: () => false, isUrlAllowed: () => true,
    effectivePopupTarget: () => '', popupTargetIsNewContext: target => target === '_blank',
    isEarlyPopupActivation: event => event.type !== 'click', markPopupEventHandled: () => {},
    log() {}, err() {}, reportPopupBlocked() {}, showRestrictToast() {}, hideLinkDestination() {},
    location: { origin: 'https://nexus.test' }, SJ_CONFIG: { prefix: '/math/' }, URL,
    engine: { encodeUrl: url => '/math/' + encodeURIComponent(url) },
    frame: { url: { href: 'https://site.test/' }, go: url => navigations.push(url) },
    setTimeout: callback => { timers.add(callback); return callback; }, clearTimeout: callback => timers.delete(callback),
  });
  vm.runInContext(helper, context);
  const event = { type: 'click', button: 0, target: link, currentTarget: doc, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; }, stopImmediatePropagation() { this.stopped = true; } };
  return { context, event, link, listeners, timers, navigations, nativeHref: () => attrs.get('href'), bubble() { for (const cb of [...listeners]) cb(event); } };
}
test('site router receives an uncancelled click and a proxied href, with no full-load fallback', () => {
  const f = fixture(); f.context.newTabGuardHandler(f.event);
  assert.equal(f.event.defaultPrevented, false); assert.equal(f.event.stopped, undefined);
  assert.equal(f.link.getAttribute('href'), 'https://site.test/settings');
  assert.equal(f.nativeHref(), 'https://nexus.test/math/https%3A%2F%2Fsite.test%2Fsettings');
  f.event.preventDefault(); f.bubble();
  assert.deepEqual(f.navigations, []); assert.equal(f.link.getAttribute('href'), null);
  assert.equal(f.timers.size, 0); assert.equal(f.listeners.size, 0);
});
test('codec links keep an upstream router view and a single encoded browser destination', () => {
  const f = fixture(); f.context.engine.encodeUrl = () => '/math/nx1.test-token';
  f.context.newTabGuardHandler(f.event);
  assert.equal(f.link.getAttribute('href'), 'https://site.test/settings');
  assert.equal(f.nativeHref(), 'https://nexus.test/math/nx1.test-token');
  f.event.preventDefault(); f.bubble(); assert.deepEqual(f.navigations, []);
  assert.equal(f.nativeHref(), undefined);
});
test('relative router attributes remain relative without altering the physical proxy URL', () => {
  const f = fixture();
  f.context.Element.prototype.setAttribute.call(f.link, 'data-nexus-router-href', '/settings');
  f.context.newTabGuardHandler(f.event);
  assert.equal(f.link.getAttribute('href'), '/settings');
  assert.equal(f.nativeHref(), 'https://nexus.test/math/https%3A%2F%2Fsite.test%2Fsettings');
  f.event.preventDefault(); f.bubble(); assert.equal(f.nativeHref(), undefined);
});
test('an encoder returning a direct upstream URL is rejected before exposing an href', () => {
  const f = fixture(); f.context.engine.encodeUrl = url => url;
  f.context.newTabGuardHandler(f.event);
  assert.equal(f.nativeHref(), undefined); assert.equal(f.listeners.size, 0);
});
test('ordinary unhandled links still navigate once, inside Scramjet', () => {
  const f = fixture(); f.context.newTabGuardHandler(f.event); f.bubble();
  assert.deepEqual(f.navigations, ['https://site.test/settings']);
  assert.equal(f.event.defaultPrevented, true); assert.equal(f.link.getAttribute('href'), null);
});
test('different Scramjet event wrappers still reach the fallback exactly once', () => {
  const f = fixture(); f.event.timeStamp = 42; f.context.newTabGuardHandler(f.event);
  for (const cb of [...f.listeners]) cb({type:'click',target:f.link,timeStamp:42});
  assert.deepEqual(f.navigations, ['https://site.test/settings']); assert.equal(f.nativeHref(), undefined);
});
test('pointerdown no longer forces a navigation before click', () => {
  const f = fixture(); f.event.type = 'pointerdown'; f.context.newTabGuardHandler(f.event);
  assert.deepEqual(f.navigations, []); assert.equal(f.event.defaultPrevented, false);
});
test('popup/modifier activation remains stopped', () => {
  const f = fixture(); f.event.ctrlKey = true; f.context.newTabGuardHandler(f.event);
  assert.equal(f.event.defaultPrevented, true); assert.equal(f.event.stopped, true);
  assert.deepEqual(f.navigations, ['https://site.test/settings']); assert.equal(f.link.getAttribute('href'), null);
});
test('restricted destinations remain blocked before site dispatch', () => {
  const f = fixture(); f.context.isRestrictionActive = () => true; f.context.isUrlAllowed = () => false;
  f.context.newTabGuardHandler(f.event);
  assert.equal(f.event.stopped, true); assert.deepEqual(f.navigations, []); assert.equal(f.listeners.size, 0);
});
test('stopped propagation cleans up without forcing a second navigation', () => {
  const f = fixture(); f.context.newTabGuardHandler(f.event); f.event.preventDefault();
  for (const timer of [...f.timers]) timer();
  assert.deepEqual(f.navigations, []); assert.equal(f.link.getAttribute('href'), null); assert.equal(f.listeners.size, 0);
});
