import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const context = { window: {}, URL };
vm.runInNewContext(fs.readFileSync(new URL('../cinecat-preferences.js', import.meta.url), 'utf8'), context);
const seed = context.window.__nexusSeedCinecatPreferences;
function storage() {
  const values = new Map();
  return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
}
test('first visit seeds both real welcome choices before navigation', () => {
  const s = storage();
  assert.equal(seed(s, 'https://beta.cinecat.eu/media/tmdb-tv-97546-ted-lasso/140381/2043514'), true);
  assert.equal(JSON.parse(s.getItem('beta.cinecat.eu@__MW::locale')).state.language, 'en');
  assert.equal(JSON.parse(s.getItem('beta.cinecat.eu@__MW::uiVariant')).state.variant, 'new');
  assert.equal(s.getItem('beta.cinecat.eu@__MW::languageWelcome.v1'), 'done');
});
test('requested playback preferences replace old values on Cinecat hosts only', () => {
  const s = storage();
  s.setItem('beta.cinecat.eu@__MW::preferences', '{"state":{"enableAutoplay":true}}');
  s.setItem('aether.ist@__MW::preferences', 'untouched');
  seed(s, 'https://beta.cinecat.eu/');
  const value = JSON.parse(s.getItem('beta.cinecat.eu@__MW::preferences'));
  assert.equal(value.version, 0);
  assert.equal(Object.keys(value.state).length, 51);
  assert.equal(value.state.enableAutoplay, false);
  assert.equal(value.state.enableLowPerformanceMode, true);
  assert.equal(value.state.enableSourceOrder, true);
  assert.deepEqual(value.state.sourceOrder, ['apollo','zcdn','nesterov','teapot','velora','vienna','chase','stellar','tokyo','shibuya','aphrodite']);
  assert.deepEqual(value.state.keyboardShortcuts.randomCaption, { modifier: 'Shift', key: 'C' });
  assert.equal(s.getItem('aether.ist@__MW::preferences'), 'untouched');
  seed(s, 'https://cinecat.eu/');
  assert.deepEqual(JSON.parse(s.getItem('cinecat.eu@__MW::preferences')), value);
});
test('saved language and Classic choice survive repeated visits', () => {
  const s = storage();
  const locale = JSON.stringify({ state: { language: 'fr', other: 42 }, version: 1 });
  const ui = JSON.stringify({ state: { variant: 'classic' }, version: 0 });
  s.setItem('cinecat.eu@__MW::locale', locale);
  s.setItem('cinecat.eu@__MW::uiVariant', ui);
  seed(s, 'https://cinecat.eu/'); seed(s, 'https://cinecat.eu/');
  assert.equal(s.getItem('cinecat.eu@__MW::locale'), locale);
  assert.equal(s.getItem('cinecat.eu@__MW::uiVariant'), ui);
});
test('null or malformed values recover without deleting other preferences', () => {
  const s = storage();
  s.setItem('beta.cinecat.eu@__MW::locale', 'invalid');
  s.setItem('beta.cinecat.eu@__MW::uiVariant', JSON.stringify({ state: { variant: null, other: true }, version: 0 }));
  seed(s, 'https://beta.cinecat.eu/');
  assert.equal(JSON.parse(s.getItem('beta.cinecat.eu@__MW::uiVariant')).state.other, true);
  assert.equal(JSON.parse(s.getItem('beta.cinecat.eu@__MW::locale')).state.language, 'en');
});
test('unrelated sites and lookalikes are untouched; disabled storage does not break loading', () => {
  const s = storage();
  for (const url of ['https://aether.ist/', 'https://cinecat.eu.evil.test/', 'file:///cinecat.eu']) assert.equal(seed(s, url), false);
  assert.equal(s.values.size, 0);
  assert.equal(seed({ getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } }, 'https://beta.cinecat.eu/'), false);
});
test('embed seeds before frame navigation and service worker recognizes the helper', () => {
  const embed = fs.readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
  assert.ok(embed.indexOf('__nexusSeedCinecatPreferences(localStorage, url)') < embed.lastIndexOf('thisFrame.go('));
  assert.match(embed, /src="\/cinecat-preferences\.js\?build=/);
  assert.match(fs.readFileSync(new URL('../1k123.js', import.meta.url), 'utf8'), /path === '\/cinecat-preferences\.js'/);
});
