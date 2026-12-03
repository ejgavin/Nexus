import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const embed = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const svg = readFileSync(new URL('../nexus-svg-cdn-experimental/embed.svg', import.meta.url), 'utf8');
const readExpression = (source, declaration) => {
  const match = source.match(new RegExp('var ' + declaration + ' = ([\\s\\S]*?);'));
  assert.ok(match, `${declaration} expression exists`);
  return match[1];
};

const indexExpression = readExpression(index, 'explicitSseReplacement');
const embedExpression = readExpression(embed, 'explicitSseReplacement');
const run = (expression, context) => vm.runInNewContext(expression, context);

test('sse is the canonical flag while sseproxy remains a legacy alias', () => {
  assert.equal(run(indexExpression, { query: new URLSearchParams('sse=1') }), '1');
  assert.equal(run(indexExpression, { query: new URLSearchParams('sseproxy=1') }), '1');
  assert.equal(run(indexExpression, { query: new URLSearchParams('sse=0&sseproxy=1') }), '0');

  assert.equal(run(embedExpression, {
    transportQuery: new URLSearchParams('sse=0&sseproxy=1'), referrerQuery: null,
  }), '0');
  assert.equal(run(embedExpression, {
    transportQuery: new URLSearchParams('sseproxy=1'), referrerQuery: null,
  }), '1');
  assert.equal(run(embedExpression, {
    transportQuery: new URLSearchParams(''), referrerQuery: new URLSearchParams('sse=1'),
  }), '1');
  assert.equal(run(embedExpression, {
    transportQuery: new URLSearchParams(''), referrerQuery: new URLSearchParams('sseproxy=1'),
  }), '1');
});

test('fresh links and SVG iframe use sse and the requested somestuff title', () => {
  assert.match(index, /params\.push\('sse=1'\)/);
  assert.doesNotMatch(index, /params\.push\('sseproxy=1'\)/);
  assert.match(embed, /searchParams\.set\('sse', '1'\)/);
  assert.match(embed, /!transportQuery\.has\('sse'\) && !transportQuery\.has\('sseproxy'\)/);
  assert.match(embed, /!referrerQuery\.has\('sse'\) && !referrerQuery\.has\('sseproxy'\)/);
  assert.match(svg, /<title>somestuff<\/title>/);
  assert.match(svg, /frame\.title = 'somestuff'/);
});
