import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';

const root = fileURLToPath(new URL('../', import.meta.url));
const configSource = readFileSync(join(root, 'config.js'), 'utf8');
const scope = { location: { origin: 'https://nexus.example', href: 'https://nexus.example/config.js' } };
const context = vm.createContext({ self: scope, window: scope, URL });
vm.runInContext(configSource, context);

const legacyEncode = scope.__nexusLegacyCodecEncode;
const nx1Encode = scope.__nexusNx1CodecEncode;
const decode = scope.__nexusCodecDecode;

test('nx1 matches PeteZah’s published codec output with the Nexus prefix', () => {
  assert.equal(
    nx1Encode('https://example.com/'),
    'nx1.AAAAANAAEAAVAAAABOABaABLAAcAAnAARAAVAAvAAHABUABGAAaAAfAAIABc',
  );
});

test('nx1 round-trips full URLs and hash fragments without losing characters', () => {
  const values = [
    'https://example.com/search?q=hello%20world&sort=new#part-2',
    'https://example.com/😀/測試?value=a%2Fb&empty=',
    'http://127.0.0.1:8000/path;test?x=1+2',
    '#section-with-emoji-🎮',
    '',
  ];
  for (const value of values) assert.equal(decode(nx1Encode(value)), value);
});

test('legacy percent-encoded URLs remain readable in nx1 mode', () => {
  const url = 'https://example.com/search?name=New%20York&tag=é';
  assert.equal(decode(legacyEncode(url)), url);
  assert.equal(scope.__scramjet$config.codec.encode(url), legacyEncode(url));
  assert.equal(scope.__scramjet$config.codec.decode(legacyEncode(url)), url);
});

test('codec functions survive Scramjet stringification in an isolated realm', () => {
  const isolated = vm.createContext({});
  const encodeAgain = vm.runInContext('(' + nx1Encode.toString() + ')', isolated);
  const decodeAgain = vm.runInContext('(' + decode.toString() + ')', isolated);
  const url = 'https://example.com/über?q=a&b=2#top';
  assert.equal(decodeAgain(encodeAgain(url)), url);
  assert.equal(decodeAgain(legacyEncode(url)), url);
});

test('module queries and separately encoded hash fragments survive decoding', () => {
  assert.equal(
    decode(nx1Encode('https://example.com/module.js') + '?type=module'),
    'https://example.com/module.js?type=module',
  );
  assert.equal(
    decode(nx1Encode('https://example.com/search?q=one') + '?type=module'),
    'https://example.com/search?q=one&type=module',
  );
  assert.equal(
    decode(nx1Encode('https://example.com/page') + '#' + nx1Encode('section-🎮')),
    'https://example.com/page#section-🎮',
  );
});

test('malformed nx1 tokens fail instead of becoming arbitrary destinations', () => {
  assert.throws(() => decode('nx1.A'), /Invalid nx1 URL length/);
  assert.throws(() => decode('nx1.%%%'), /Invalid nx1 URL symbol/);
});

test('service-worker URL repairs decode both formats and preserve the source format', () => {
  const worker = readFileSync(join(root, '1k123.js'), 'utf8');
  const start = worker.indexOf('function decodeApplicationPath(');
  const end = worker.indexOf('var _hydrated = false;', start);
  assert.ok(start >= 0 && end > start);
  const workerContext = vm.createContext({
    self: { ...scope, location: { origin: 'https://nexus.example' } },
    _pref: '/math/',
    _engine: { config: { nexusCodecMode: 'nx1' } },
    URL,
  });
  vm.runInContext(worker.slice(start, end), workerContext);
  const target = 'https://example.com/?page=2#details';
  const oldSource = 'https://nexus.example/math/' + legacyEncode(target);
  const newSource = 'https://nexus.example/math/' + nx1Encode(target);
  assert.equal(workerContext.decodeApplicationPath(new URL(oldSource).pathname), target);
  assert.equal(workerContext.decodeApplicationPath(new URL(newSource).pathname), target);
  assert.equal(workerContext.encodeApplicationUrl(target, oldSource), oldSource);
  assert.equal(workerContext.encodeApplicationUrl(target, newSource), newSource);
  assert.equal(workerContext.encodeApplicationUrl(target).startsWith('https://nexus.example/math/nx1.'), true);
});

test('service-worker wrapper and relative-module repairs understand nx1 paths', () => {
  const worker = readFileSync(join(root, '1k123.js'), 'utf8');
  const context = vm.createContext({
    self: { ...scope, location: { origin: 'https://nexus.example' } },
    _pref: '/math/',
    URL,
  });
  const helpersStart = worker.indexOf('function decodeApplicationPath(');
  const helpersEnd = worker.indexOf('var _hydrated = false;', helpersStart);
  vm.runInContext(worker.slice(helpersStart, helpersEnd), context);
  const unwrapStart = worker.indexOf('function unwrapAppUrl(');
  const unwrapEnd = worker.indexOf('var _requestBodyStreamsTransfer', unwrapStart);
  vm.runInContext(worker.slice(unwrapStart, unwrapEnd), context);
  const relativeStart = worker.indexOf('function decodedApplicationTarget(');
  const relativeEnd = worker.indexOf('async function repairRelativeApplicationRequest(', relativeStart);
  vm.runInContext(worker.slice(relativeStart, relativeEnd), context);

  const target = 'https://example.com/app/page';
  const wrapped = 'https://nexus.example/math/' + nx1Encode(target);
  assert.equal(context.unwrapAppUrl('/math/' + nx1Encode(wrapped)), target);
  assert.equal(context.relativeApplicationTarget({ request: { referrer: wrapped } }, new URL(wrapped)), null);
  const brokenModule = new URL('https://nexus.example/math/app.js?type=module');
  const repair = context.relativeApplicationTarget({ request: { referrer: wrapped } }, brokenModule);
  assert.equal(repair.target.href, 'https://example.com/app.js?type=module');
});

test('nested relative WASM paths unwrap against the proxied game page in both codecs', () => {
  const worker = readFileSync(join(root, '1k123.js'), 'utf8');
  const context = vm.createContext({
    self: { ...scope, location: { origin: 'https://nexus.example' } },
    _pref: '/math/_nexus-v142/',
    URL,
  });
  const helpersStart = worker.indexOf('function decodeApplicationPath(');
  const helpersEnd = worker.indexOf('var _hydrated = false;', helpersStart);
  vm.runInContext(worker.slice(helpersStart, helpersEnd), context);
  const unwrapStart = worker.indexOf('function unwrapAppUrl(');
  const unwrapEnd = worker.indexOf('var _requestBodyStreamsTransfer', unwrapStart);
  vm.runInContext(worker.slice(unwrapStart, unwrapEnd), context);

  const gamePage = 'https://telatro.tomcat.sh/game/';
  const alreadyProxiedWasm = 'https://nexus.example/math/_nexus-v142/love.wasm';
  for (const encode of [legacyEncode, nx1Encode]) {
    const nested = 'https://nexus.example/math/_nexus-v142/' + encode(alreadyProxiedWasm);
    const requestPath = '/math/_nexus-v142/' + encode(nested);
    assert.equal(
      context.unwrapAppUrl(requestPath, gamePage),
      'https://telatro.tomcat.sh/game/love.wasm',
    );
  }
});
