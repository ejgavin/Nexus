import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source = readFileSync(new URL('../embed.html',import.meta.url),'utf8');
test('restriction startup does not show a popup, but blocked navigations still warn',()=>{
  const code = source.slice(source.indexOf('  function updateLockBanner()'),source.indexOf('  var restrictClose'));
  let notices = 0;
  vm.runInNewContext(code,{isRestrictionActive:()=>true,showRestrictToast:()=>notices++});
  assert.equal(notices,0);
  const navigation = source.slice(source.indexOf('  async function loadUrl(url)'),source.indexOf('  function loadFromHash'));
  assert.match(navigation,/isRestrictionActive\(\) && !isUrlAllowed\(url\)/);
  assert.match(navigation,/showRestrictToast\(hostname\)/);
});
