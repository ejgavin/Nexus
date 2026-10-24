import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const helper = source.slice(source.indexOf('  function hideHoveredLinkDestination('), source.indexOf('  var popupBlockSequence'));
test('hover and keyboard focus synchronously hide the actual composed-path link', () => {
  const anchor = {}, doc = {}, calls = [];
  const context = vm.createContext({ popupLinkFromTarget: (target, event) => event.pathLink || target,
    hideLinkDestination: (link, document) => calls.push([link, document]) });
  vm.runInContext(helper, context);
  for (const type of ['pointerover', 'mouseover', 'focusin']) context.hideHoveredLinkDestination({ type, target: {}, pathLink: anchor, currentTarget: doc });
  assert.equal(calls.length, 3);
  for (const call of calls) assert.deepEqual(call, [anchor, doc]);
  for (const event of ['pointerover', 'mouseover', 'focusin']) assert.ok(source.includes("doc.addEventListener('" + event + "', hideHoveredLinkDestination, true)"));
});
test('restored link hrefs are hidden immediately rather than waiting for an idle scan', () => {
  assert.match(source, /if \(record\.target\.getAttribute\('href'\)\) hideLinkDestination\(record\.target, doc\)/);
});
