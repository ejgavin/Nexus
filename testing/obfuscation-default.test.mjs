import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

for (const [file, start, end, enabled] of [
  ['index.html', '  var explicitProxiedFontObfuscation =', '  var cleanParam =', 'proxiedFontObfuscationEnabled'],
  ['embed.html', '  var proxyFontObfuscationRaw =', '  var proxyFontMappingsPromise =', 'proxyFontObfuscationEnabled'],
]) {
  const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const helper = source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  test(file + ': default on, with saved and URL opt-outs', () => {
    for (const [params, saved, expected] of [
      ['', null, true], ['', '1', true], ['', '0', false],
      ['proxyobfuscate=0', null, false], ['proxyobfuscate=1', '0', true],
      ['proxiedobfuscate=0', null, false], ['proxied-font-obfuscation=off', null, false],
    ]) {
      const query = new URLSearchParams(params);
      const context = vm.createContext({ query, qs: query, localStorage: { getItem: () => saved } });
      vm.runInContext(helper, context);
      assert.equal(context[enabled], expected, `${params}, saved=${saved}`);
    }
  });
}

test('parent does not lock a normal saved setting through a forced URL flag', () => {
  const source = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /else if \(proxiedFontObfuscationEnabled\)\s*\{\s*params\.push\('proxyobfuscate=1'\)/);
  assert.match(source, /proxiedFontObfuscationEnabled = true;\s*useProxiedFontObfuscationInput\.checked = true;/);
});
