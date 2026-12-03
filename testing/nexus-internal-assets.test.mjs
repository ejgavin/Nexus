import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const start = html.indexOf('  var nexusAssetBaseUrl =');
const end = html.indexOf("  log('embed.html script starting'", start);
assert.ok(start >= 0 && end > start, 'embed declares its internal asset URL helper');
const helperSource = html.slice(start, end);

function assetUrl(base, href, path) {
  const context = vm.createContext({
    URL,
    NEXUS_BASE: base,
    location: { href, origin: new URL(href).origin },
  });
  vm.runInContext(helperSource, context);
  return context.nexusAssetUrl(path);
}

test('internal assets stay under the jsDelivr repository root', () => {
  const base = '/gh/ejgavin/Nexus@73d35cf64cdeb826872e639b32546a6c05e34e5d/';
  const href = 'https://cdn.jsdelivr.net' + base + 'embed.html';
  assert.equal(
    assetUrl(base, href, '/plusjakartasans-obf-reverse-mappings.json'),
    'https://cdn.jsdelivr.net' + base + 'plusjakartasans-obf-reverse-mappings.json?nexusasset=1',
  );
  assert.equal(
    assetUrl(base, href, '/fonts/plusjakartasans-obf.woff'),
    'https://cdn.jsdelivr.net' + base + 'fonts/plusjakartasans-obf.woff?nexusasset=1',
  );
});

test('internal asset URLs retain normal root hosting and reject base escapes', () => {
  const href = 'https://nexus.example/embed.html';
  assert.equal(assetUrl('/', href, '/config.js'), 'https://nexus.example/config.js?nexusasset=1');
  assert.throws(() => assetUrl('/gh/user/repo@main/', href, '../outside.js'), /escaped the application base/);
});
