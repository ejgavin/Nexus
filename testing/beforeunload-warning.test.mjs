import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const embed = readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
const start = index.indexOf("window.addEventListener('beforeunload'");
const end = index.indexOf('    });', start) + '    });'.length;

test('main Nexus workspace asks before unloading, without hooking the proxied embed', () => {
  assert.ok(start >= 0 && end > start, 'main workspace registers a beforeunload handler');
  assert.doesNotMatch(embed, /addEventListener\(['"]beforeunload['"]/);
  let handler;
  vm.runInNewContext(index.slice(start, end), {
    window: { addEventListener(type, callback) { assert.equal(type, 'beforeunload'); handler = callback; } },
  });
  let prevented = false;
  const event = { preventDefault() { prevented = true; }, returnValue: undefined };
  handler(event);
  assert.equal(prevented, true);
  assert.equal(event.returnValue, '');
});
