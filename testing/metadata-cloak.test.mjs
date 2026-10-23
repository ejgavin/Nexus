import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const helper = source.slice(source.indexOf('function nexusPageMetadataCloak('), source.indexOf('function installHyperbeamRealmBootstrap('));
test('cloaks titles and descriptive metadata, including subsequent site updates, without changing functional metadata', () => {
  let notify;
  const names = ['description', 'og:title', 'twitter:title', 'apple-mobile-web-app-title', 'viewport', 'referrer', 'og:url'];
  const tags = names.map(name => ({ attrs: { name, content: 'original' },
    getAttribute(key) { return this.attrs[key]; }, setAttribute(key, value) { this.attrs[key] = value; } }));
  const doc = { title: 'Monochrome', head: { querySelectorAll: () => tags } };
  const context = vm.createContext({ document: doc, MutationObserver: class {
    constructor(fn) { notify = fn; } disconnect() {} observe() {}
  } });
  vm.runInContext(helper + '\nnexusPageMetadataCloak();', context);
  assert.equal(doc.title, 'somestuffv2');
  assert.deepEqual(tags.map(tag => tag.attrs.content), ['somestuffv2', 'somestuffv2', 'somestuffv2', 'somestuffv2', 'original', 'original', 'original']);
  doc.title = 'Changed by SPA'; tags[0].attrs.content = 'new description';
  notify();
  assert.equal(doc.title, 'somestuffv2'); assert.equal(tags[0].attrs.content, 'somestuffv2');
});
