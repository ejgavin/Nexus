import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const worker = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const embed = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const start = worker.indexOf('var _krillionLowPowerSeedPromise = null;');
const end = worker.indexOf('\nasync function ensureConfig(', start);
let persisted = 0;
const jar = { cookies: {}, setCookies: cookies => cookies.forEach(raw => {
  const [pair, ...attributes] = raw.split(';');
  const [name, value] = pair.split('=');
  const domain = attributes.find(part => /domain=/i.test(part))?.split('=')[1].trim().replace(/^\./, '') || 'krillion.io';
  const path = attributes.find(part => /path=/i.test(part))?.split('=')[1].trim() || '/';
  jar.cookies[`${domain}@${path}@${name}`] = { name, value, domain, path };
}), dump: () => JSON.stringify({ cookies: jar.cookies }) };
const context = vm.createContext({ URL, _engineReady: Promise.resolve(), _engine: { cookieStore: jar },
  persistScramjetStoreValue: async (name, data) => { assert.equal(name, 'cookies'); assert.ok(data); persisted++; } });
vm.runInContext(worker.slice(start, end) + ';this.seed=setKrillionLowPowerCookie;', context);

test('seeds the requested secure, persistent cookie for Krillion and persists its jar', async () => {
  const result = await context.seed('https://krillion.io/');
  const cookies = Object.values(jar.cookies);
  assert.equal(cookies.length, 1);
  assert.equal(cookies[0].name, 'krillion-low-power');
  assert.equal(cookies[0].value, '1');
  assert.equal(cookies[0].domain, 'krillion.io');
  assert.equal(result.name, 'krillion-low-power');
  assert.equal(persisted, 1);
});

test('overwrites stale values and removes path duplicates rather than keeping a conflicting cookie', async () => {
  jar.cookies['krillion.io@/@krillion-low-power'] = { name: 'krillion-low-power', value: '0', domain: 'krillion.io', path: '/' };
  jar.cookies['krillion.io@/api@krillion-low-power'] = { name: 'krillion-low-power', value: '0', domain: 'krillion.io', path: '/api' };
  await context.seed('https://www.krillion.io/');
  const cookies = Object.values(jar.cookies).filter(cookie => cookie.name === 'krillion-low-power');
  assert.equal(cookies.length, 1);
  assert.equal(cookies[0].value, '1');
  assert.equal(cookies[0].path, '/');
  assert.equal(persisted, 2);
});

test('does not rewrite an already-canonical cookie on every request', async () => {
  const result = await context.seed('https://krillion.io/');
  assert.equal(result.set, 0);
  assert.equal(persisted, 2);
});

test('refuses to write this cookie for non-Krillion hosts', async () => {
  await assert.rejects(context.seed('https://krillion.io.evil.test/'), /requires a krillion\.io URL/);
  assert.equal(Object.values(jar.cookies).filter(cookie => cookie.name === 'krillion-low-power').length, 1);
  assert.equal(persisted, 2);
});

test('the worker re-enforces the cookie before every proxied Krillion request', () => {
  const handler = worker.slice(worker.indexOf('async function handleRequest(event)'));
  const enforcement = handler.indexOf('await setKrillionLowPowerCookie(krillionDestination.origin + \'/\')');
  const forward = handler.indexOf('if (routeApplicationRequest(event, url))');
  assert.ok(enforcement >= 0 && forward > enforcement);
  assert.match(handler.slice(enforcement - 500, forward), /unwrapAppUrl\(url\.pathname\)/);
});

test('the proxied document context receives the cookie before site scripts run', () => {
  const helperStart = embed.indexOf('  function syncKrillionContextCookie(');
  const helperEnd = embed.indexOf('\n  async function seedAetherPreferences(', helperStart);
  const pageJar = { cookies: { old: { name: 'krillion-low-power', value: '0', domain: '.krillion.io' } },
    setCookies(cookies) { this.written = cookies[0]; }, };
  const cookieRecords = [];
  const documentPrototype = {};
  Object.defineProperty(documentPrototype, 'cookie', { configurable: true,
    get() { return cookieRecords.map(item => `${item.name}=${item.value}`).join('; '); },
    set(value) {
      const [pair] = String(value).split(';'); const [name, cookieValue] = pair.split('=');
      const old = cookieRecords.findIndex(item => item.name === name);
      if (old >= 0) cookieRecords.splice(old, 1);
      cookieRecords.push({ name, value: cookieValue });
    } });
  const pageDocument = Object.create(documentPrototype);
  const testContext = vm.createContext({ URL });
  vm.runInContext(embed.slice(helperStart, helperEnd) + ';this.sync=syncKrillionContextCookie;', testContext);
  assert.equal(testContext.sync({ Document: { prototype: documentPrototype }, document: pageDocument },
    { cookieStore: pageJar, url: new URL('https://krillion.io/') }, 'https://krillion.io/'), true);
  assert.match(pageJar.written, /^krillion-low-power=1;/);
  assert.equal(pageDocument.cookie, 'krillion-low-power=1');
  assert.deepEqual(Object.keys(pageJar.cookies), []);
  pageDocument.cookie = 'krillion-low-power=0; Path=/';
  assert.match(pageDocument.cookie, /krillion-low-power=1/);
  assert.equal(cookieRecords.find(item => item.name === 'krillion-low-power').value, '1');
  assert.equal(testContext.sync({ document: {} }, { cookieStore: pageJar }, 'https://other.test/'), false);
  assert.match(embed, /syncKrillionContextCookie\(contextWindow, e && e\.client, lastAllowedUrl \|\| url\)/);
});
