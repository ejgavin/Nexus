import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const html=fs.readFileSync(new URL('../embed.html',import.meta.url),'utf8');
const start=html.indexOf('  function createBoundedDocumentScan(doc, scan) {');
const end=html.indexOf('\n  function ',start+10);
function fixture(hidden=false) {
  let id=0;const timers=new Map(),frames=new Map(),listeners=new Map(),calls=[];
  const doc={hidden,documentElement:{isConnected:true},
    addEventListener:(name,cb)=>listeners.set(name,cb),removeEventListener:name=>listeners.delete(name),
    defaultView:{requestAnimationFrame:cb=>{frames.set(++id,cb);return id;},cancelAnimationFrame:id=>frames.delete(id)}};
  const context=vm.createContext({Set,Array,window:doc.defaultView,
    setTimeout:(cb,ms)=>{timers.set(++id,{cb,ms});return id;},clearTimeout:id=>timers.delete(id)});
  vm.runInContext(html.slice(start,end),context);
  const queue=context.createBoundedDocumentScan(doc,roots=>calls.push(roots));
  return {doc,queue,timers,frames,listeners,calls,run(){[...timers.values()][0]?.cb();}};
}
test('100000 hidden mutations collapse into one document scan and one timer',()=>{
  const f=fixture(true);
  for(let i=0;i<100000;i++)f.queue.add({isConnected:true});
  assert.equal(f.frames.size,0);assert.equal(f.timers.size,1);
  f.run();assert.equal(f.calls.length,1);assert.equal(f.calls[0].length,1);assert.equal(f.calls[0][0],f.doc.documentElement);
  assert.equal(f.timers.size,0);
});
test('hiding a page cancels a suspended animation frame and switches to a timer',()=>{
  const f=fixture();f.queue.add({isConnected:true});assert.equal(f.frames.size,1);
  f.doc.hidden=true;f.listeners.get('visibilitychange')();
  assert.equal(f.frames.size,0);assert.equal(f.timers.size,1);
  assert.equal([...f.timers.values()][0].ms,250);f.run();assert.equal(f.calls.length,1);
});
test('frame and timer cannot run a batch twice; disposed queues release callbacks',()=>{
  const f=fixture();const root={isConnected:true};f.queue.add(root);f.queue.add(root);
  const frame=[...f.frames.values()][0];frame();f.run();assert.equal(f.calls.length,1);
  f.queue.add(root);f.queue.dispose();f.queue.add(root);
  assert.equal(f.frames.size,0);assert.equal(f.timers.size,0);assert.equal(f.listeners.size,0);
});
test('detached nodes are not passed to scanning hooks',()=>{
  const f=fixture(true),root={isConnected:true};f.queue.add(root);root.isConnected=false;
  f.run();assert.equal(f.calls.length,0);
});
