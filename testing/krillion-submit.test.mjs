import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const source = readFileSync(new URL('../hybrid/index.mjs', import.meta.url), 'utf8');
const start = source.indexOf('function alignKrillionRequestHeaders(');
const end = source.indexOf('\n}\n', start) + 2;
const context = vm.createContext({});
vm.runInContext(source.slice(start, end) + ';this.align=alignKrillionRequestHeaders;', context);

test('forces the low-power cookie on every Krillion request and preserves other cookies', () => {
  const headers = { Cookie: 'session=abc; krillion-low-power=0; theme=dark' };
  const result = context.align({ hostname: 'play.krillion.io', pathname: '/api/game' }, 'GET', headers);
  assert.equal(result.Cookie, 'session=abc; theme=dark; krillion-low-power=1');
  assert.equal(headers.Cookie, 'session=abc; krillion-low-power=0; theme=dark');
  assert.deepEqual(context.align({ hostname: 'other.test', pathname: '/api/game' }, 'GET', headers), headers);
});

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
  const outside = context.align({ hostname: 'example.test', pathname: '/api/submit' }, 'POST', input);
  assert.equal(outside, input);
  for (const [path, method] of [['/api/submit', 'GET'], ['/api/party/token', 'POST']]) {
    const result = context.align({ hostname: 'krillion.io', pathname: path }, method, input);
    assert.equal(result.origin, input.origin);
    assert.equal(result.Cookie, 'krillion-low-power=1');
  }
  assert.equal(context.align({ hostname: 'krillion.io.evil.test', pathname: '/api/submit' }, 'POST', input), input);
});
