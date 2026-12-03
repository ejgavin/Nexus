import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../nexus-access-gate.js', import.meta.url), 'utf8');
function run(framed, ua, crossOrigin = false, href = 'https://nexus.test/') {
  const calls = [];
  const window = { stop() { calls.push('stop'); }, location: { href, replace(url) { calls.push(url); } } };
  const pageUrl = new URL(href);
  window.location.pathname = pageUrl.pathname;
  window.self = window;
  if (crossOrigin) Object.defineProperty(window, 'top', { get() { throw new Error('denied'); } });
  else window.top = framed ? {} : window;
  const gateScriptUrl = /^\/aboutblanktesting(?:\/|$)/.test(pageUrl.pathname)
    ? new URL('/nexus-access-gate.js', href).href
    : new URL('nexus-access-gate.js', href).href;
  const document = { currentScript: { src: gateScriptUrl }, open() {}, write(value) { calls.push(value); }, close() {} };
  vm.runInNewContext(source, { window, document, navigator: { userAgent: ua }, URL });
  return calls;
}
test('ordinary direct visitors are denied', () => {
  assert.equal(run(false, 'Mozilla/5.0')[1], 'https://nexus.test/access-denied.html');
});
test('access denied redirect remains under a CDN package subpath', () => {
  assert.equal(run(false, 'Mozilla/5.0', false, 'https://cdn.jsdelivr.net/gh/user/repo@latest/embed.html')[1],
    'https://cdn.jsdelivr.net/gh/user/repo@latest/access-denied.html');
});
test('same-origin and cross-origin frames are allowed', () => {
  assert.deepEqual(run(true, 'Mozilla/5.0'), []);
  assert.deepEqual(run(true, 'Mozilla/5.0', true), []);
});
test('Twitterbot user agents are allowed at top level', () => {
  assert.deepEqual(run(false, 'Twitterbot/1.0'), []);
  assert.deepEqual(run(false, 'twitterbot/1.0'), []);
});
test('aboutblanktesting paths allow any user agent only at the exact page route', () => {
  for (const path of ['/aboutblanktesting', '/aboutblanktesting/', '/aboutblanktesting/index.html']) {
    assert.deepEqual(run(false, 'Mozilla/5.0', false, 'https://nexus.test' + path), []);
  }
  assert.equal(run(false, 'Mozilla/5.0', false, 'https://nexus.test/aboutblanktesting/other.html')[0], 'stop');
});
test('every static HTML entry point gates before application scripts', () => {
  const root = new URL('../', import.meta.url);
  function walk(url) {
    for (const entry of fs.readdirSync(url, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const child = new URL(entry.name + (entry.isDirectory() ? '/' : ''), url);
      if (entry.isDirectory()) walk(child);
      else if (entry.name.endsWith('.html') && !['access-denied.html', '404.html'].includes(entry.name)) {
        const html = fs.readFileSync(child, 'utf8');
        assert.match(html.match(/<script\b[^>]*>/i)?.[0] || '', /nexus-access-gate\.js/, child.pathname);
      }
    }
  }
  walk(root);
});
test('service worker rejects top-level navigation, not iframe navigation or assets', () => {
  const worker = fs.readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
  const start = worker.indexOf('  // A top-level navigation');
  const end = worker.indexOf('\n  try {', start);
  const gate = worker.slice(start, end);
  function check(destination, ua, pathname = '/', base = '/') {
    let response;
    const event = { request: { mode: destination === 'script' ? 'cors' : 'navigate', destination,
      url: 'https://nexus.test' + pathname, headers: new Headers({ 'user-agent': ua }) },
      respondWith(value) { response = value; } };
    vm.runInNewContext('(function(event) {' + gate + '\n})(event)', { event, URL, Response, _nexusBase: base });
    return response;
  }
  assert.equal(check('document', 'Chrome').status, 403);
  assert.equal(check('iframe', 'Chrome'), undefined);
  assert.equal(check('script', 'Chrome'), undefined);
  assert.equal(check('document', 'Twitterbot/1.0'), undefined);
  assert.equal(check('document', 'Chrome', '/access-denied.html'), undefined);
  assert.equal(check('document', 'Chrome', '/gh/user/repo@latest/access-denied.html', '/gh/user/repo@latest/'), undefined);
  assert.equal(check('document', 'Chrome', '/aboutblanktesting', '/'), undefined);
  assert.equal(check('document', 'Chrome', '/aboutblanktesting/', '/'), undefined);
  assert.equal(check('document', 'Chrome', '/aboutblanktesting/index.html', '/'), undefined);
  assert.equal(check('document', 'Chrome', '/aboutblanktesting/other.html', '/').status, 403);
  assert.equal(check('document', 'Chrome', '/gh/user/repo@latest/aboutblanktesting/', '/gh/user/repo@latest/'), undefined);
});
