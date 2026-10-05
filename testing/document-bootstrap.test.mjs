import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('function insertDocumentBootstrap('), source.indexOf('function installHyperbeamRealmBootstrap('));
const context = {};
vm.runInNewContext(code, context);
const bootstrap = '<script data-test-bootstrap="1">boot()</script>';
test('compatibility scripts follow the doctype and precede application scripts in the head', () => {
  const html = '<!DOCTYPE html><html lang="en"><head data-app="yt"><script>app()</script></head><body>page</body></html>';
  const result = context.insertDocumentBootstrap(html, bootstrap);
  assert.equal(result, html.replace('<head data-app="yt">', '<head data-app="yt">' + bootstrap));
  assert.ok(result.indexOf('<!DOCTYPE') < result.indexOf(bootstrap));
});
test('headless documents keep their doctype, leading comments and root attributes', () => {
  for (const html of ['\uFEFF<!--a-->\n<!doctype html>\n<body>page', '<!doctype html><HTML lang="en"><body>page', '<body>page']) {
    const result = context.insertDocumentBootstrap(html, bootstrap);
    assert.equal(result.replace(bootstrap, ''), html);
    if (/<!doctype/i.test(html)) assert.ok(result.toLowerCase().indexOf('<!doctype') < result.indexOf(bootstrap));
    assert.ok(result.indexOf(bootstrap) < result.indexOf('<body>'));
  }
});
test('service-worker response injection uses the standards-preserving helper', () => {
  assert.match(source, /event\.responseBody = insertDocumentBootstrap\(event\.responseBody, bootstrap\)/);
  assert.doesNotMatch(source, /event\.responseBody = bootstrap \+ event\.responseBody/);
});
