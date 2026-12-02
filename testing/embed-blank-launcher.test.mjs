import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const source = html.slice(html.indexOf('  function launchCurrentEmbedInBlank('), html.indexOf('  function isAlreadyBlankCloaked('));

test('cloak button hides only inside an accessible about:blank ancestor', () => {
  const helper = html.slice(html.indexOf('  function isAlreadyBlankCloaked('), html.indexOf('  var cloakButton ='));
  const context = vm.createContext({});
  vm.runInContext(helper, context);
  const top = { location: { href: 'about:blank' } }; top.parent = top;
  const child = { parent: top };
  assert.equal(context.isAlreadyBlankCloaked(child), true);
  top.location.href = 'https://example.com/';
  assert.equal(context.isAlreadyBlankCloaked(child), false);
  assert.equal(context.isAlreadyBlankCloaked(top), false);
  const inaccessible = { parent: { get location() { throw new Error('cross origin'); } } };
  assert.equal(context.isAlreadyBlankCloaked(inaccessible), false);
});
function setup({ blocked = false, allowed = true, current = 'https://example.com/current?q=hello#section' } = {}) {
  const children = [], messages = [], calls = [];
  const doc = { title: '', documentElement: { style: {} }, body: { style: {}, appendChild: e => children.push(e) },
    head: { appendChild() {} }, createElement: tag => ({ tag, style: {} }) };
  const popup = { closed: false, opener: {}, document: doc, close() { this.closed = true; } };
  const context = vm.createContext({
    URL, TextEncoder, btoa, lastAllowedUrl: 'https://example.com/original',
    frame: { url: new URL(current) },
    location: new URL('https://nexus.test/embed?restrict=example.com&codec=nx1&longpollws=1#https://example.com/original'),
    document: { title: 'IXL', querySelector: () => null },
    window: { open(...args) { calls.push(args); return blocked ? null : popup; } },
    isUrlAllowed: () => allowed, showEmbedBlankFeedback: message => messages.push(message),
  });
  vm.runInContext(source, context);
  return { context, popup, children, messages, calls };
}

test('trusted click opens about:blank synchronously and frames the current URL with all embed options', () => {
  const s = setup();
  s.context.launchCurrentEmbedInBlank({ isTrusted: true });
  assert.deepEqual(s.calls, [['about:blank', '_blank']]);
  const iframe = s.children[0];
  const url = new URL(iframe.src);
  assert.equal(url.origin, 'https://cdn.jsdelivr.net');
  assert.equal(url.pathname, '/gh/ejgavin/Nexus@latest/nexus-svg-cdn-experimental/embed.svg');
  assert.equal(url.search, '?restrict=example.com&codec=nx1&longpollws=1');
  assert.equal(Buffer.from(url.hash.slice(5), 'base64').toString('utf8'), 'https://example.com/current?q=hello#section');
  assert.equal(iframe.tag, 'iframe');
  assert.equal(iframe.allowFullscreen, true);
  assert.equal(s.popup.opener, null);
});

test('pending startup falls back to the selected target when the frame URL is unavailable', () => {
  const s = setup(); s.context.frame = null;
  s.context.launchCurrentEmbedInBlank({ isTrusted: true });
  const url = new URL(s.children[0].src);
  assert.equal(Buffer.from(url.hash.slice(5), 'base64').toString('utf8'), 'https://example.com/original');
});

test('synthetic clicks and destinations outside the restriction do not open tabs', () => {
  const s = setup(); s.context.launchCurrentEmbedInBlank({ isTrusted: false });
  assert.equal(s.calls.length, 0);
  const restricted = setup({ allowed: false }); restricted.context.launchCurrentEmbedInBlank({ isTrusted: true });
  assert.equal(restricted.calls.length, 0);
});

test('blocked popups give feedback without changing the current page', () => {
  const s = setup({ blocked: true }); s.context.launchCurrentEmbedInBlank({ isTrusted: true });
  assert.equal(s.children.length, 0);
  assert.match(s.messages[0], /Allow popups/);
});
