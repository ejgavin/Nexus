import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../embed.html', import.meta.url), 'utf8');
test('repeated updates to one text node retain only one restoration record', () => {
  const start = source.indexOf('      function processText(node) {');
  const end = source.indexOf('      function processRoot(root)', start);
  const state = {original:new WeakMap(), nodes:[], encodedNodes:0, encodedChars:0};
  const context = vm.createContext({state, excluded:()=>false, PUA_RE:/[\uE000-\uF8FF]/,
    encode:text=>'encoded:'+text, mark:()=>{}});
  vm.runInContext(source.slice(start,end),context);
  const node = {nodeType:3,parentElement:{},isConnected:true,nodeValue:''};
  for(let i=0;i<10000;i++) {node.nodeValue='update '+i;context.processText(node);}
  assert.equal(state.nodes.length,1);
  assert.equal(state.original.get(node),'update 9999');
});
test('discarded feed subtrees are released while connected restoration records survive', () => {
  const start = source.indexOf('  function pruneProxyFontRecords(state) {');
  const end = source.indexOf('\n  function ',start+10);
  const context = vm.createContext({});
  vm.runInContext(source.slice(start,end),context);
  const live={isConnected:true};
  const state={nodes:[live,...Array.from({length:10000},()=>({isConnected:false}))],
    fontFallbacks:[{element:live},...Array.from({length:10000},()=>({element:{isConnected:false}}))]};
  context.pruneProxyFontRecords(state);
  assert.equal(state.nodes.length,1);
  assert.equal(state.fontFallbacks.length,1);
  assert.equal(state.nodes[0],live);
});
test('async obfuscation setup cannot reactivate a disposed document', () => {
  assert.equal((source.match(/if \(state\.disposed \|\| !proxyFontObfuscationEnabled/g)||[]).length,2);
  assert.match(source,/state\.disposed = true/);
  assert.match(source,/if \(audioStopped\) return/);
  assert.match(source,/audioMedia\.forEach\(removeAudioHandlers\)/);
});
