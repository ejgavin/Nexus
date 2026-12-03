import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = new URL('../nexus-svg-cdn-experimental/', import.meta.url);
const nexusRoot = new URL('../', import.meta.url);
const readSvg = name => readFileSync(fileURLToPath(new URL(name, root)), 'utf8');

function launch(svg, href) {
  const source = svg.match(/<script\b[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/script>/i)?.[1];
  assert.ok(source, 'SVG contains an executable launcher script');
  const frame = { src: '', style: {}, setAttribute() {}, addEventListener() {} };
  const mount = { appendChild(node) { this.child = node; } };
  const body = { parentElement: { namespaceURI: 'http://www.w3.org/2000/svg' }, prepend() {} };
  const document = {
    documentElement: { getAttribute() { return ''; }, setAttribute() {} },
    querySelector: selector => selector === 'body' ? body : null,
    getElementById: id => id === 'nexus-app-mount' ? mount : { textContent: '', style: {} },
    createElementNS: (_namespace, tagName) => tagName === 'iframe' ? frame : {},
    createElement: () => ({}),
  };
  const loading = { textContent: '', style: {} };
  const url = new URL(href);
  vm.runInNewContext(source, {
    URL,
    URLSearchParams,
    location: { href: url.href, search: url.search, hash: url.hash },
    document,
    window: {},
  });
  return { frame: mount.child, loading };
}

test('SVG bootstrap repairs jsDelivr HTML source and injects the repository base', () => {
  let loadHandler;
  // Re-run in a harness that captures the dynamic iframe's load callback.
  const source = readSvg('embed.svg').match(/<script\b[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/script>/i)[1];
  const fakeFrame = { src: '', style: {}, setAttribute() {}, addEventListener(type, handler) { if (type === 'load') loadHandler = handler; } };
  const mount = { appendChild(node) { this.child = node; } };
  const body = { parentElement: { namespaceURI: 'http://www.w3.org/2000/svg' }, prepend() {} };
  const document = {
    documentElement: { getAttribute() { return ''; }, setAttribute() {} },
    querySelector: selector => selector === 'body' ? body : null,
    getElementById: id => id === 'nexus-app-mount' ? mount : { textContent: '', style: {} },
    createElementNS: (_namespace, tagName) => tagName === 'iframe' ? fakeFrame : {},
    createElement: () => ({}),
  };
  vm.runInNewContext(source, {
    URL,
    URLSearchParams,
    location: { href: 'https://cdn.jsdelivr.net/gh/ejgavin/Nexus@a90ef207/nexus-svg-cdn-experimental/embed.svg?longpollws=1#https://example.com/', search: '?longpollws=1', hash: '#https://example.com/' },
    document,
    window: {},
    console,
  });
  const childListeners = {};
  let written = '';
  const childDocument = {
    body: { textContent: '<!doctype html><html><head></head><body><div id="container"></div></body></html>' },
    open() {},
    addEventListener(type, handler) { childListeners[type] = handler; },
    write(markup) { written = markup; },
    close() { childListeners.DOMContentLoaded?.(); },
  };
  fakeFrame.contentDocument = childDocument;
  loadHandler();
  assert.match(written, /<base href="https:\/\/cdn\.jsdelivr\.net\/gh\/ejgavin\/Nexus@a90ef207\/"/);
  assert.match(written, /window\.__NEXUS_SVG_BASE="\/gh\/ejgavin\/Nexus@a90ef207\/";window\.__NEXUS_SVG_HYDRATED=true;window\.__NEXUS_SVG_INITIAL_HASH="https:\/\/example\.com\/"/);
  assert.equal(fakeFrame.style.visibility, 'visible');
});

test('embed SVG is a full-viewport launcher that does not reference Netlify', () => {
  const source = readSvg('embed.svg');
  assert.match(source, /^<\?xml/);
  assert.match(source, /<svg\b/);
  assert.doesNotMatch(source, /viewBox="0 0 100 100"|preserveAspectRatio="none"/);
  assert.match(source, /<foreignObject\b/);
  assert.match(source, /document\.createElementNS\(xhtmlNamespace, tagName, options\)/);
  assert.match(source, /frame\.setAttribute\('allow', 'fullscreen \*; gamepad \*; picture-in-picture \*'\)/);
  assert.doesNotMatch(source, /autoplay \*|clipboard-read \*|clipboard-write \*/);
  assert.doesNotMatch(source, /<iframe\b/);
  assert.doesNotMatch(source, /netlify\.app/i);
  assert.match(source, /new URL\('\.\.\/', location\.href\)/);
  assert.match(source, /window\.__NEXUS_SVG_BASE = appBase\.pathname/);
  assert.match(source, /window\.__NEXUS_SVG_HYDRATED=true/);
  assert.match(source, /window\.__NEXUS_SVG_INITIAL_HASH=/);
});

test('embed SVG loads the current repository HTML from the same jsDelivr ref', () => {
  const { frame } = launch(
    readSvg('embed.svg'),
    'https://cdn.jsdelivr.net/gh/ejgavin/Nexus@latest/nexus-svg-cdn-experimental/embed.svg?httpbridge=1&longpollws=1#https://example.net/watch',
  );
  const destination = new URL(frame.src);
  assert.equal(destination.origin, 'https://cdn.jsdelivr.net');
  assert.equal(destination.pathname, '/gh/ejgavin/Nexus@latest/embed.html');
  assert.equal(destination.searchParams.get('httpbridge'), '1');
  assert.equal(destination.searchParams.get('longpollws'), '1');
  assert.equal(destination.hash, '#https://example.net/watch');
});

test('embed SVG ignores an external app override', () => {
  const { frame, loading } = launch(
    readSvg('embed.svg'),
    'https://portal.example/nexus-svg-cdn-experimental/embed.svg?app=https%3A%2F%2Fsparkly-bunny-a6142a.netlify.app&target=https%3A%2F%2Fexample.org%2F&proxyobfuscate=1',
  );
  const destination = new URL(frame.src);
  assert.equal(destination.origin, 'https://portal.example');
  assert.equal(destination.pathname, '/embed.html');
  assert.equal(destination.searchParams.has('app'), false);
  assert.equal(destination.searchParams.get('proxyobfuscate'), '1');
  assert.equal(destination.hash, '#https://example.org/');
  assert.equal(loading.textContent, '');
});

test('embed SVG preserves already-base64-encoded target fragments', () => {
  const encoded = 'b64.aHR0cHM6Ly9leGFtcGxlLmNvbS9nYW1l';
  const { frame } = launch(
    readSvg('embed.svg'),
    `https://cdn.jsdelivr.net/gh/ejgavin/Nexus@latest/nexus-svg-cdn-experimental/embed.svg?restrict=example.com#${encoded}`,
  );
  const destination = new URL(frame.src);
  assert.equal(destination.searchParams.get('restrict'), 'example.com');
  assert.equal(destination.hash, `#${encoded}`);
});

test('the current embed page uses repository-relative assets and service-worker scope', () => {
  const html = readFileSync(fileURLToPath(new URL('embed.html', nexusRoot)), 'utf8');
  const config = readFileSync(fileURLToPath(new URL('config.js', nexusRoot)), 'utf8');
  const worker = readFileSync(fileURLToPath(new URL('1k123.js', nexusRoot)), 'utf8');
  const mux = readFileSync(fileURLToPath(new URL('m4thx/index.js', nexusRoot)), 'utf8');
  assert.doesNotMatch(html, /(?:src|href)="\//);
  assert.match(html, /var NEXUS_BASE = window\.__NEXUS_SVG_BASE \|\| new URL\('\.\/', location\.href\)\.pathname;/);
  assert.match(html, /if \(window\.__NEXUS_SVG_HYDRATED\) loadFromHash\(\);/);
  assert.match(html, /window\.__NEXUS_SVG_INITIAL_HASH/);
  assert.match(html, /navigator\.serviceWorker\.register\(scriptUrl,\s*\{\s*updateViaCache:\s*'none',\s*scope:\s*NEXUS_BASE/);
  assert.match(config, /new URL\('\.\/', self\.location\.href\)\.pathname/);
  assert.match(config, /self\.__nexusProxyPrefix = nexusAssetBase \+ 'math\/_nexus-v158\/'/);
  assert.match(worker, /importScripts\(_nexusBase \+ 'config\.js/);
  assert.match(worker, /importScripts\(_nexusBase \+ _p \+ _f\)/);
  assert.match(html, /location\.origin \+ NEXUS_BASE \+ 'e7px\/index\.mjs'/);
  assert.match(html, /location\.origin \+ NEXUS_BASE \+ 'l9cx\/index\.mjs'/);
  assert.match(html, /location\.origin \+ NEXUS_BASE \+ 'baremod\/index\.mjs'/);
  assert.match(mux, /globalThis\.NEXUS_BASE \|\| '\.\/'\) \+ 'm4thx\/worker\.js'/);
});
