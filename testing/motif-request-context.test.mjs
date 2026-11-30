import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../hybrid/index.mjs', import.meta.url), 'utf8');
const start = source.indexOf('function alignMotifChatRequestHeaders(');
const end = source.indexOf('\nfunction errorDetails(', start);
assert.ok(start >= 0 && end > start, 'Motif request-context helper is present');
const context = {
  URL,
  headerValue(headers, name) {
    const key = Object.keys(headers || {}).find(entry => entry.toLowerCase() === String(name).toLowerCase());
    return key ? String(headers[key] || '') : '';
  },
};
vm.runInNewContext(source.slice(start, end), context);

test('Motif chat POST gets target-site Origin and Referer', () => {
  const headers = {
    origin: 'https://sparkly-bunny-a6142a.netlify.app',
    Referer: 'https://sparkly-bunny-a6142a.netlify.app/math/_nexus-v155/https%3A%2F%2Fchat.motiftech.io%2Fchat',
    'Next-Action': 'action-id',
    'Content-Type': 'text/plain;charset=UTF-8',
  };
  const remote = new URL('https://chat.motiftech.io/chat');
  const aligned = context.alignMotifChatRequestHeaders(remote, 'POST', headers);

  assert.equal(aligned.Origin, 'https://chat.motiftech.io');
  assert.equal(aligned.Referer, 'https://chat.motiftech.io/chat');
  assert.equal(aligned['Next-Action'], 'action-id');
  assert.equal(aligned['Content-Type'], 'text/plain;charset=UTF-8');
  assert.equal(Object.keys(aligned).some(name => name.toLowerCase() === 'origin' && name !== 'Origin'), false);
  assert.equal(Object.keys(aligned).some(name => name.toLowerCase() === 'referer' && name !== 'Referer'), false);
});

test('Motif chat POST preserves a target-origin Referer and its conversation query', () => {
  const headers = {
    Origin: 'https://sparkly-bunny-a6142a.netlify.app',
    Referer: 'https://chat.motiftech.io/chat?chatID=conversation-123',
  };
  const aligned = context.alignMotifChatRequestHeaders(new URL('https://chat.motiftech.io/chat'), 'POST', headers);
  assert.equal(aligned.Origin, 'https://chat.motiftech.io');
  assert.equal(aligned.Referer, 'https://chat.motiftech.io/chat?chatID=conversation-123');
});

test('Motif context repair leaves non-chat and non-POST requests untouched', () => {
  const headers = { Origin: 'https://other.example', Referer: 'https://other.example/page', 'X-Test': 'keep' };
  assert.equal(context.alignMotifChatRequestHeaders(new URL('https://chat.motiftech.io/chat'), 'GET', headers), headers);
  assert.equal(context.alignMotifChatRequestHeaders(new URL('https://chat.motiftech.io/api/chat'), 'POST', headers), headers);
  assert.equal(context.alignMotifChatRequestHeaders(new URL('https://example.com/chat'), 'POST', headers), headers);
});

test('Motif Next.js Server Action POST selects the HTTP bridge before Bare', () => {
  const remote = new URL('https://chat.motiftech.io/chat');
  assert.equal(context.shouldUseMotifChatBridge(remote, 'POST', { 'Next-Action': 'opaque-id' }), true);
  assert.equal(context.shouldUseMotifChatBridge(remote, 'POST', { 'Content-Type': 'text/plain' }), false);
  assert.equal(context.shouldUseMotifChatBridge(remote, 'GET', { 'Next-Action': 'opaque-id' }), false);
  assert.equal(context.shouldUseMotifChatBridge(new URL('https://example.com/chat'), 'POST', { 'Next-Action': 'opaque-id' }), false);
});
