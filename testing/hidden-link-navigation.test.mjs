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
  const link = { ownerDocument: doc, getAttribute: key => attrs.get(key) ?? null,
    setAttribute: (key, value) => attrs.set(key, value), removeAttribute: key => attrs.delete(key) };
  const context = vm.createContext({
    destinationDispatchLinks: new WeakSet(),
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
  return { context, event, link, listeners, timers, navigations, bubble() { for (const cb of [...listeners]) cb(event); } };
}
test('site router receives an uncancelled click and a proxied href, with no full-load fallback', () => {
  const f = fixture(); f.context.newTabGuardHandler(f.event);
  assert.equal(f.event.defaultPrevented, false); assert.equal(f.event.stopped, undefined);
  assert.equal(f.link.getAttribute('href'), '/math/https%3A%2F%2Fsite.test%2Fsettings');
  f.event.preventDefault(); f.bubble();
  assert.deepEqual(f.navigations, []); assert.equal(f.link.getAttribute('href'), null);
  assert.equal(f.timers.size, 0); assert.equal(f.listeners.size, 0);
});
test('ordinary unhandled links still navigate once, inside Scramjet', () => {
  const f = fixture(); f.context.newTabGuardHandler(f.event); f.bubble();
  assert.deepEqual(f.navigations, ['https://site.test/settings']);
  assert.equal(f.event.defaultPrevented, true); assert.equal(f.link.getAttribute('href'), null);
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
