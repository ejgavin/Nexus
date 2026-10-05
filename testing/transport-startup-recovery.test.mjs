import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const html = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const source = html.slice(html.indexOf('  async function setPageOwnedTransport('), html.indexOf('  async function waitForTransport('))
  .replace('import(moduleAddress.href)', 'loadModule(moduleAddress.href)');
function context(error, parent = false) {
  const events = [], loaded = [], attached = [];
  class Transport { constructor(...args) { this.args = args; } }
  const s = {
    URL, location: new URL('https://nexus.test/embed'), setT: 'setTransport',
    hasSameOriginTopLevelParent: () => parent,
    requestTopLevelTransport: async () => { throw error; },
    withTimeout: promise => promise, transportPhase: (...args) => events.push(args), log() {},
    transportErrorDetails: error => String(error),
    connection: {
      setTransport: async () => { throw error; },
      setRemoteTransport: async (...args) => attached.push(args),
    },
    loadModule: async url => { loaded.push(url); return { default: Transport }; },
  };
  vm.runInNewContext(source, s);
  return { s, events, loaded, attached };
}
test('worker import failure recovers identical gateway arguments in direct and workspace embeds', async () => {
  for (const parent of [false, true]) {
    const c = context(new TypeError('Failed to fetch dynamically imported module'), parent);
    const args = ['wisp-disabled', 'https://gateway.test/api/bare/', 'https://gateway.test/api/wsbridge/'];
    assert.equal(await c.s.setTransportWithTopLevelFallback('/hybrid/index.mjs?build=test', args, 1000, 'transport'), true);
    assert.deepEqual(c.attached[0][0].args, args);
    const url = new URL(c.loaded[0]);
    assert.equal(url.origin, 'https://nexus.test');
    assert.equal(url.searchParams.get('nexusasset'), '1');
    assert.equal(c.events.at(-1)[0], 'transport-page-owned-recovery');
  }
});
test('direct embeds retain the real local failure instead of a nonexistent parent error', async () => {
  const error = new Error('SharedWorker ping failed');
  const c = context(error);
  await assert.rejects(c.s.setTransportWithTopLevelFallback('/hybrid/index.mjs', [], 100, 'transport'), value => value === error);
  assert.equal(c.loaded.length, 0);
});
test('module recovery never imports a destination or untrusted external module', async () => {
  for (const module of ['https://destination.test/hybrid/index.mjs', '/math/https%3A%2F%2Fdestination.test']) {
    const error = new Error('Failed to fetch dynamically imported module');
    const c = context(error);
    await assert.rejects(c.s.setPageOwnedTransport(module, [], 100, 'transport', error), value => value === error);
    assert.equal(c.loaded.length, 0);
  }
});
