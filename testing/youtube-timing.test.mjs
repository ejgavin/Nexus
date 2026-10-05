import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../1k123.js', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('function youtubeTimingBootstrap()'), source.indexOf('function installHyperbeamRealmBootstrap(event)'));
test('YouTube telemetry cannot abort rendering for a negative proxy-relative timestamp', () => {
  const perf = { mark(name, options) {
    if (options?.startTime < 0) throw new TypeError('negative start time');
    return { name, ...options };
  } };
  vm.runInNewContext(code + '\nyoutubeTimingBootstrap();', { performance: perf });
  const options = { startTime: -500, detail: { preserved: true } };
  const result = perf.mark('mark_pr', options);
  assert.equal(result.startTime, 0);
  assert.equal(result.detail, options.detail);
  assert.equal(options.startTime, -500);
  assert.equal(perf.mark('mark_pr', { startTime: 12 }).startTime, 12);
  assert.throws(() => perf.mark('other', options), /negative/);
});
