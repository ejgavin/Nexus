import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const embed = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const start = embed.indexOf('  function installModulePreloadMarker(');
const end = embed.indexOf('\n  function activeCleanSelectors(', start);
assert.ok(start >= 0 && end > start, 'runtime module-preload hook should exist');

const context = vm.createContext({});
vm.runInContext(embed.slice(start, end), context);

class Node {
  constructor() {
    this.children = [];
  }

  appendChild(node) {
    this.children.push(node);
    return node;
  }

  insertBefore(node) {
    this.children.push(node);
    return node;
  }

  replaceChild(node) {
    this.children.push(node);
    return node;
  }
}

class Element extends Node {
  constructor(tagName) {
    super();
    this.tagName = String(tagName).toUpperCase();
    this.localName = String(tagName).toLowerCase();
    this.attributes = new Map();
  }

  setAttribute(name, value) {
    this.attributes.set(String(name).toLowerCase(), String(value));
  }

  getAttribute(name) {
    return this.attributes.has(String(name).toLowerCase())
      ? this.attributes.get(String(name).toLowerCase())
      : null;
  }
}

class HTMLLinkElement extends Element {
  constructor() {
    super('link');
  }

  get href() {
    return this.getAttribute('href') || '';
  }

  set href(value) {
    this.setAttribute('href', value);
  }

  get rel() {
    return this.getAttribute('rel') || '';
  }

  set rel(value) {
    this.setAttribute('rel', value);
  }
}

function makeRealm() {
  return { HTMLLinkElement, Element, Node };
}

test('runtime hook marks dynamically created Vite-style modulepreload links', () => {
  assert.equal(context.installModulePreloadMarker(makeRealm()), true);

  const link = new HTMLLinkElement();
  link.rel = 'modulepreload';
  link.href = '/assets/chunk.js?asset=9#entry';
  assert.equal(link.getAttribute('href'), '/assets/chunk.js?asset=9&type=module#entry');

  // The marker is idempotent across repeated writes and repeated context setup.
  link.href = link.href;
  assert.equal(link.getAttribute('href'), '/assets/chunk.js?asset=9&type=module#entry');
  assert.equal(context.installModulePreloadMarker(makeRealm()), true);
  assert.equal(link.getAttribute('href'), '/assets/chunk.js?asset=9&type=module#entry');
});

test('runtime hook handles href-before-rel and setAttribute paths', () => {
  const hrefFirst = new HTMLLinkElement();
  hrefFirst.href = '/assets/lazy.js';
  hrefFirst.rel = 'preload modulepreload';
  assert.equal(hrefFirst.getAttribute('href'), '/assets/lazy.js?type=module');

  const attributes = new HTMLLinkElement();
  attributes.setAttribute('href', '/assets/attribute.js?cache=1');
  attributes.setAttribute('rel', 'modulepreload');
  assert.equal(attributes.getAttribute('href'), '/assets/attribute.js?cache=1&type=module');
});

test('runtime hook leaves non-module links and non-HTTP resource URLs alone', () => {
  const preconnect = new HTMLLinkElement();
  preconnect.rel = 'preconnect';
  preconnect.href = 'https://cdn.example.test';
  assert.equal(preconnect.getAttribute('href'), 'https://cdn.example.test');

  const dataLink = new HTMLLinkElement();
  dataLink.rel = 'modulepreload';
  dataLink.href = 'data:text/javascript,export%20{}';
  assert.equal(dataLink.getAttribute('href'), 'data:text/javascript,export%20{}');
});
