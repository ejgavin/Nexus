import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../nexus-access-gate.js', import.meta.url), 'utf8');
function run(framed, ua, crossOrigin = false) {
  const calls = [];
  const window = { stop() { calls.push('stop'); }, location: { replace(url) { calls.push(url); } } };
  window.self = window;
  if (crossOrigin) Object.defineProperty(window, 'top', { get() { throw new Error('denied'); } });
  else window.top = framed ? {} : window;
  const document = { open() {}, write(value) { calls.push(value); }, close() {} };
  vm.runInNewContext(source, { window, document, navigator: { userAgent: ua } });
  return calls;
}
test('ordinary direct visitors are denied', () => {
  assert.equal(run(false, 'Mozilla/5.0')[1], '/access-denied.html');
});
test('same-origin and cross-origin frames are allowed', () => {
  assert.deepEqual(run(true, 'Mozilla/5.0'), []);
  assert.deepEqual(run(true, 'Mozilla/5.0', true), []);
});
test('Twitterbot user agents are allowed at top level', () => {
  assert.deepEqual(run(false, 'Twitterbot/1.0'), []);
  assert.deepEqual(run(false, 'twitterbot/1.0'), []);
});
test('every static HTML entry point gates before application scripts', () => {
  const root = new URL('../', import.meta.url);
  function walk(url) {
    for (const entry of fs.readdirSync(url, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const child = new URL(entry.name + (entry.isDirectory() ? '/' : ''), url);
      if (entry.isDirectory()) walk(child);
      else if (entry.name.endsWith('.html') && entry.name !== 'access-denied.html') {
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
  function check(destination, ua, pathname = '/') {
    let response;
    const event = { request: { mode: destination === 'script' ? 'cors' : 'navigate', destination,
      url: 'https://nexus.test' + pathname, headers: new Headers({ 'user-agent': ua }) },
      respondWith(value) { response = value; } };
    vm.runInNewContext('(function(event) {' + gate + '\n})(event)', { event, URL, Response });
    return response;
  }
  assert.equal(check('document', 'Chrome').status, 403);
  assert.equal(check('iframe', 'Chrome'), undefined);
  assert.equal(check('script', 'Chrome'), undefined);
  assert.equal(check('document', 'Twitterbot/1.0'), undefined);
  assert.equal(check('document', 'Chrome', '/access-denied.html'), undefined);
});
