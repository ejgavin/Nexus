import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = new URL('../nexus-svg-cdn-experimental/', import.meta.url);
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

test('SVG entry documents are full-viewport, active SVG documents with a real iframe', () => {
  for (const name of ['index.svg', 'live.svg', 'embed.svg']) {
    const source = readSvg(name);
    assert.match(source, /^<\?xml/);
    assert.match(source, /<svg\b/);
    assert.doesNotMatch(source, /viewBox="0 0 100 100"|preserveAspectRatio="none"/);
    assert.match(source, /<foreignObject\b/);
    assert.match(source, /<iframe\b[^>]*id="nexus-app"/);
    assert.match(source, /allow="[^"]*fullscreen/);
    assert.doesNotMatch(source, /<iframe\b[^>]*\bsandbox=/i);
  }
  assert.equal(readSvg('index.svg'), readSvg('live.svg'));
});

test('home SVG opens the deployed full Nexus app and forwards query options and hash targets', () => {
  const { frame } = launch(
    readSvg('live.svg'),
    'https://cdn.jsdelivr.net/gh/ejgavin/Nexus@main/nexus-svg-cdn-experimental/live.svg?app=https%3A%2F%2Fsparkly-bunny-a6142a.netlify.app&httpbridge=1#https://example.com/path?q=1',
  );
  const destination = new URL(frame.src);
  assert.equal(destination.origin, 'https://sparkly-bunny-a6142a.netlify.app');
  assert.equal(destination.pathname, '/index.html');
  assert.equal(destination.searchParams.get('httpbridge'), '1');
  assert.equal(destination.searchParams.has('app'), false);
  assert.equal(destination.hash, '#https://example.com/path?q=1');
});

test('home SVG supports a local or self-hosted Nexus origin and target query', () => {
  const { frame } = launch(
    readSvg('index.svg'),
    'https://portal.example/nexus.svg?app=http%3A%2F%2Flocalhost%3A8138&target=https%3A%2F%2Fexample.org%2F&proxyobfuscate=1',
  );
  const destination = new URL(frame.src);
  assert.equal(destination.href, 'http://localhost:8138/index.html?proxyobfuscate=1#https://example.org/');
});

test('home SVG rejects a subdirectory app deployment the service worker cannot support', () => {
  const { frame, loading } = launch(readSvg('index.svg'), 'https://portal.example/nexus.svg?app=https%3A%2F%2Fhost.example%2Fnexus%2F');
  assert.equal(frame.src, '');
  assert.match(loading.textContent, /invalid app URL/i);
});

test('embed SVG opens the full Nexus embed page and preserves transport settings', () => {
  const { frame } = launch(
    readSvg('embed.svg'),
    'https://cdn.jsdelivr.net/gh/ejgavin/Nexus@main/nexus-svg-cdn-experimental/embed.svg?app=https%3A%2F%2Fsparkly-bunny-a6142a.netlify.app&httpbridge=1&longpollws=1#https://example.net/watch',
  );
  const destination = new URL(frame.src);
  assert.equal(destination.pathname, '/embed.html');
  assert.equal(destination.searchParams.get('httpbridge'), '1');
  assert.equal(destination.searchParams.get('longpollws'), '1');
  assert.equal(destination.hash, '#https://example.net/watch');
});

test('SVG launcher refuses non-web app protocols instead of navigating to them', () => {
  const { frame, loading } = launch(readSvg('index.svg'), 'https://portal.example/nexus.svg?app=javascript%3Aalert(1)');
  assert.equal(frame.src, '');
  assert.match(loading.textContent, /invalid app URL/i);
});
