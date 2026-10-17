import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const helper = source.slice(source.indexOf('  var cinecatRenderCleanup ='), source.indexOf('  function observeProxiedDocumentReady('));
test('Cinecat loader stays over the empty loaded shell until stable visible content renders', () => {
  let now = 100, next, nodes = [], hides = 0;
  const context = vm.createContext({ URL, Date: { now: () => now },
    setTimeout(fn) { next = fn; return 1; }, clearTimeout() { next = null; },
    setStatus() { hides++; }, window: { __nexusDiagnostic() {} } });
  vm.runInContext(helper, context);
  const win = { document: { querySelectorAll() { return nodes; } },
    getComputedStyle() { return { visibility: 'visible', opacity: '1' }; } };
  const tick = () => { now += 200; const fn = next; next = null; fn?.(); };
  context.dismissRenderedPageLoader(win, 'https://beta.cinecat.eu/media/test');
  tick(); tick(); assert.equal(hides, 0);
  nodes = [{ tagName: 'MAIN', innerText: 'Loading…', getBoundingClientRect: () => ({ width: 500, height: 400 }) }];
  tick(); tick(); assert.equal(hides, 0);
  nodes[0].innerText = 'Choose a source';
  tick(); tick(); tick(); assert.equal(hides, 0);
  tick(); assert.equal(hides, 1); assert.equal(next, null);
});
test('other sites dismiss immediately and navigation cleanup stops pending checks', () => {
  let pending, hides = 0;
  const context = vm.createContext({ URL, Date,
    setTimeout(fn) { pending = fn; return 1; }, clearTimeout() { pending = null; },
    setStatus() { hides++; }, window: { __nexusDiagnostic() {} } });
  vm.runInContext(helper, context);
  context.dismissRenderedPageLoader({}, 'https://example.com/');
  assert.equal(hides, 1);
  context.dismissRenderedPageLoader({}, 'https://cinecat.eu/');
  context.cinecatRenderCleanup();
  assert.equal(pending, null); assert.equal(hides, 1);
});
