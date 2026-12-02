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
  const frame = { src: '', addEventListener() {} };
  const loading = { textContent: '', style: {} };
  const url = new URL(href);
  vm.runInNewContext(source, {
    URL,
    URLSearchParams,
    location: { href: url.href, search: url.search, hash: url.hash },
    document: { getElementById: id => id === 'nexus-app' ? frame : loading },
  });
  return { frame, loading };
}

test('embed SVG is a full-viewport launcher that does not reference Netlify', () => {
  const source = readSvg('embed.svg');
  assert.match(source, /^<\?xml/);
  assert.match(source, /<svg\b/);
  assert.doesNotMatch(source, /viewBox="0 0 100 100"|preserveAspectRatio="none"/);
  assert.match(source, /<foreignObject\b/);
  assert.match(source, /<iframe\b[^>]*id="nexus-app"/);
  assert.match(source, /allow="[^"]*fullscreen/);
  assert.doesNotMatch(source, /<iframe\b[^>]*\bsandbox=/i);
  assert.doesNotMatch(source, /netlify\.app/i);
  assert.match(source, /new URL\('\.\.\/', location\.href\)/);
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
  assert.match(html, /var NEXUS_BASE = new URL\('\.\/', location\.href\)\.pathname;/);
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
