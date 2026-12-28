import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Exercise the real extension callbacks, with ComfyUI's queue and widget API mocked.
const source = readFileSync(new URL('../web/picker.js', import.meta.url), 'utf8')
  .replace(/^import .*;\s*$/gm, '');
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => {resolve=a; reject=b;}); return {promise,resolve,reject}; };
async function setup({count=500, seed=0, queue, infoGate, stopGate}={}) {
  const submitted=[], calls=[], alerts=[];
  let extension;
  class MockNode {
    constructor() {
      this.widgets=[{name:'filename',value:'test.txt',options:{}},{name:'split_mode',value:'One line',options:{values:[]}},{name:'seed',value:seed,options:{}}];
      this.inputs=[];
    }
    addWidget(type,name,value,callback,options={}) { const w={type,name,value,callback,options}; this.widgets.push(w); return w; }
    setDirtyCanvas() {}
  }
  let node;
  const app={registerExtension(e){extension=e;}, async queuePrompt(n,b){
    const v=node.widgets.find(w=>w.name==='seed').value;
    submitted.push(v % count + 1);
    assert.equal(n,0); assert.equal(b,1);
    return queue ? queue(v, submitted.length) : true;
  }};
  const api={async fetchApi(url,options){
    calls.push({url,options});
    if(url.startsWith('/txt_prompt_picker/info?')) { if(infoGate) await infoGate.promise; return {ok:true,json:async()=>({count})}; }
    if (stopGate && (url==='/queue' || url==='/interrupt')) await stopGate.promise;
    return {ok:true};
  }};
  vm.runInNewContext(source,{app,api,URLSearchParams,window:{alert:x=>alerts.push(x)},console});
  await extension.beforeRegisterNodeDef(MockNode,{name:'TxtPromptPicker'});
  node=new MockNode(); node.onNodeCreated();
  const widget=name=>{const w=node.widgets.find(x=>x.name===name); assert.ok(w,name); return w;};
  const gen=()=>widget('▶ Generate Prompts').callback();
  const stop=()=>widget('⏹ Stop Entire Series').callback();
  const setRange=(first,last)=>{widget('Generation mode').value='Selected range'; widget('Start prompt').value=first; widget('End prompt (0 = last)').value=last;};
  const status=()=>widget('Queue status').value;
  return {node,widget,gen,stop,setRange,status,submitted,calls,alerts};
}
const seq=(a,b)=>Array.from({length:b-a+1},(_,i)=>a+i);

test('range 201–300: exactly 100 jobs and original seed restored', async()=>{
  const x=await setup({seed:77}); x.setRange(201,300); await x.gen();
  assert.deepEqual(x.submitted,seq(201,300)); assert.equal(x.widget('seed').value,77); assert.match(x.status(),/Queued 100 jobs/); assert.equal(x.alerts.length,0);
});
test('requested 0–100 starts at first prompt and produces 100 jobs',async()=>{
  const x=await setup(); x.setRange(0,100); await x.gen(); assert.deepEqual(x.submitted,seq(1,100));
});
test('1–1 and 500–500 each queue exactly one correct prompt',async()=>{
  for(const n of [1,500]){const x=await setup(); x.setRange(n,n); await x.gen(); assert.deepEqual(x.submitted,[n]);}
});
test('End 0 means last; works on a short file',async()=>{
  const x=await setup({count:5}); x.setRange(3,0); await x.gen(); assert.deepEqual(x.submitted,[3,4,5]);
});
test('invalid ranges and empty file queue nothing',async()=>{
  for(const [a,b] of [[3,2],[501,0],[-1,3],[1,501],[1.5,4],[1,NaN],[1,-1]]){
    const x=await setup(); x.setRange(a,b); await x.gen(); assert.deepEqual(x.submitted,[]); assert.equal(x.alerts.length,1);
  }
  const x=await setup({count:0}); await x.gen(); assert.deepEqual(x.submitted,[]); assert.equal(x.alerts.length,1);
});
test('All prompts still wraps around the legacy seed and ignores range fields',async()=>{
  const x=await setup({count:5,seed:3}); x.widget('Start prompt').value=500; await x.gen(); assert.deepEqual(x.submitted,[4,5,1,2,3]); assert.equal(x.widget('seed').value,8);
});
test('range UI controls do not enter the execution prompt',async()=>{
  const x=await setup(); for(const n of ['Generation mode','Start prompt','End prompt (0 = last)']){
    assert.equal(x.widget(n).options.serialize,false); assert.notEqual(x.widget(n).serialize,false);
  }
});
test('stop while getting count: no submissions and no new run until original exits',async()=>{
  const infoGate=deferred(); const x=await setup({infoGate}); x.setRange(2,5);
  const run=x.gen(); await x.stop(); await x.gen(); infoGate.resolve(); await run;
  assert.deepEqual(x.submitted,[]); assert.match(x.status(),/Stopped/);
});
test('stop during in-flight queue request repeats clear and interrupt; no new run during stop',async()=>{
  const gate=deferred(), started=deferred(); const x=await setup({seed:72,queue:()=>{started.resolve();return gate.promise;}});
  x.setRange(3,7); const run=x.gen(); await started.promise; const stop=x.stop(); await x.gen();
  gate.resolve(true); await Promise.all([run,stop]);
  assert.deepEqual(x.submitted,[3]); assert.equal(x.widget('seed').value,72);
  assert.deepEqual(x.calls.slice(1).map(v=>v.url),['/queue','/interrupt','/queue','/interrupt']);
  for (const c of x.calls.filter(v=>v.url==='/queue')) assert.deepEqual(JSON.parse(c.options.body),{clear:true});
  assert.match(x.status(),/Stopped/);
});
test('stop after submission finished clears queue and interrupts',async()=>{
  const x=await setup({count:3}); await x.gen(); await x.stop(); assert.deepEqual(x.calls.slice(1).map(v=>v.url),['/queue','/interrupt']); assert.match(x.status(),/Stopped/);
});
test('a rejected queue submission is not reported as success; no later prompts are submitted',async()=>{
  const x=await setup({queue:(_,i)=>i===1}); x.setRange(3,5); await x.gen(); assert.deepEqual(x.submitted,[3,4]); assert.match(x.status(),/Error after 1 queued/); assert.equal(x.alerts.length,1);
});
test('changing generation mode mid-run does not change range or restoration',async()=>{
  const gate=deferred(), started=deferred(); const x=await setup({seed:13,queue:(_,i)=>{if(i===1){started.resolve();return gate.promise;}return true;}});
  x.setRange(2,4); const run=x.gen(); await started.promise; x.widget('Generation mode').value='All prompts'; gate.resolve(true); await run;
  assert.deepEqual(x.submitted,[2,3,4]); assert.equal(x.widget('seed').value,13);
});
test('changing split mode while submitting prevents further submissions',async()=>{
  const gate=deferred(), started=deferred(); const x=await setup({queue:()=>{started.resolve();return gate.promise;}});
  x.setRange(2,4); const run=x.gen(); await started.promise; x.widget('split_mode').value='Blank line'; gate.resolve(true); await run;
  assert.deepEqual(x.submitted,[2]); assert.match(x.status(),/changed during queueing/);
});
test('a connected seed (which would override the selected range) is rejected',async()=>{
  const x=await setup(); x.node.inputs=[{name:'seed',link:42}]; x.setRange(2,4); await x.gen(); assert.deepEqual(x.submitted,[]); assert.equal(x.alerts.length,1);
});
