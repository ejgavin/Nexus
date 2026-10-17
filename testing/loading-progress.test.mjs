import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const helper = source.slice(source.indexOf('  function createLoadingProgress()'), source.indexOf('\n  function setStatus(text)'));
test('progress listens to the captured native worker container before DOMContentLoaded', () => {
  assert.match(source, /e\.client && e\.client\.serviceWorker/);
  assert.match(source, /progressMessages\.startMessages\(\)/);
});
function setup() {
  let now = 100;
  const bar = { attrs: {}, style: { setProperty() {} }, setAttribute(key, value) { this.attrs[key] = value; } };
  const count = {}, value = {};
  const context = vm.createContext({ Map, Date: { now: () => now }, document: { getElementById: id => ({ 'loading-progress': bar, 'loading-progress-count': count, 'loading-progress-percent': value })[id] } });
  vm.runInContext(helper, context);
  const progress = context.createLoadingProgress();
  const send = (id, phase, startedAt = now) => progress.observe({ type: 'nexus-load-progress', requestId: id, phase, startedAt });
  return { progress, send, bar, count, value, advance() { now++; } };
}
test('counts distinct requests and responses, with monotonic estimated progress until readiness', () => {
  const s = setup(); s.progress.begin(); s.progress.stage('Loading page…');
  s.send('a', 'start'); s.send('b', 'start'); s.send('a', 'response'); s.send('a', 'response');
  assert.equal(s.count.textContent, '1 / 2 responses');
  const previous = Number(s.bar.attrs['aria-valuenow']);
  s.send('c', 'start'); assert.ok(Number(s.bar.attrs['aria-valuenow']) >= previous);
  s.send('b', 'failed'); assert.equal(s.count.textContent, '2 / 3 responses');
  assert.ok(Number(s.bar.attrs['aria-valuenow']) < 100);
  s.progress.finish(); assert.equal(s.value.textContent, '100%');
  s.send('c', 'response'); assert.equal(s.count.textContent, 'Page ready');
});
test('new navigation resets progress and ignores stale messages, including completion before start delivery', () => {
  const s = setup(); s.progress.begin(); s.send('old', 'start'); s.advance(); s.progress.begin();
  s.send('old', 'response', 100); assert.equal(s.count.textContent, 'Getting ready…');
  s.send('new', 'response'); s.send('new', 'start'); assert.equal(s.count.textContent, '1 / 1 responses');
});
test('startup failures stop progress without claiming completion', () => {
  const s = setup(); s.progress.begin(); s.progress.stage('Transport failed — try refreshing');
  s.send('a', 'response'); s.progress.finish(); assert.equal(s.count.textContent, 'Load interrupted');
  assert.notEqual(s.value.textContent, '100%');
});
test('service worker progress targets only existing initiating clients', async () => {
  const worker = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
  const start = worker.indexOf('function sendLoadingProgress(');
  const helper = worker.slice(start, worker.indexOf("\nself.addEventListener('fetch'", start));
  const lookups = [], messages = [];
  const context = vm.createContext({ self: { clients: { async get(id) { lookups.push(id); return { postMessage: message => messages.push(message) }; } } } });
  vm.runInContext(helper, context);
  context.sendLoadingProgress({ clientId: '', resultingClientId: 'future' }, 'a', 'start', 100);
  context.sendLoadingProgress({ clientId: 'current' }, 'b', 'response', 100);
  await Promise.resolve();
  assert.deepEqual(lookups, ['current']); assert.equal(messages[0].requestId, 'b');
});
