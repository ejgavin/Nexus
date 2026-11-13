import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const source = readFileSync(new URL('../hybrid/index.mjs', import.meta.url), 'utf8');
const start = source.indexOf('function alignKrillionSubmissionHeaders(');
const end = source.indexOf('\n}\n', start) + 2;
const context = vm.createContext({});
vm.runInContext(source.slice(start, end) + ';this.align=alignKrillionSubmissionHeaders;', context);

test('sets first-party Origin and Referer only for Krillion answer submissions', () => {
  const input = { origin: 'https://sparkly-bunny-a6142a.netlify.app', 'content-type': 'application/json' };
  const output = context.align({ hostname: 'krillion.io', pathname: '/api/submit' }, 'POST', input);
  assert.equal(output.origin, 'https://krillion.io');
  assert.equal(output.referer, 'https://krillion.io/');
  assert.equal(output['content-type'], 'application/json');
  assert.equal(input.origin, 'https://sparkly-bunny-a6142a.netlify.app');
});

test('does not modify unrelated requests, methods, or paths', () => {
  const input = { origin: 'https://elsewhere.test' };
  for (const [host, path, method] of [
    ['example.test', '/api/submit', 'POST'], ['krillion.io', '/api/submit', 'GET'],
    ['krillion.io', '/api/party/token', 'POST'], ['krillion.io.evil.test', '/api/submit', 'POST'],
  ]) assert.equal(context.align({ hostname: host, pathname: path }, method, input), input);
});
