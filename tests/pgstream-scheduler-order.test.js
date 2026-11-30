'use strict';
// Evaluator dispatch order (ruling Q1 of the round-5 delta, 2026-11-30; the
// NS_EVALUATOR_ORDER switch is deleted, C8(2)): write-driven work goes ahead of
// time-only ('due') work, each oldest first, and a due cycle owed for
// DUE_AGING_MS is promoted so it never starves behind writes (INC-C2, C2(10)).
// The starvation oracle below is a kept gate on the clinical deadline; its one
// red control removes the aging promotion (strict priority).
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const scheduler=require('../lib/pgstream/activity-scheduler');
const {DUE_AGING_MS}=scheduler;
const tick=async()=>{for(let i=0;i<3;i++){await new Promise(r=>setTimeout(r,8));for(let j=0;j<10;j++)await new Promise(r=>setImmediate(r));}};
const settle=async(turns=4)=>{for(let i=0;i<turns;i++)await new Promise(resolve=>setImmediate(resolve));};
function lab({rows=[]}={}){
 let release;const held=new Promise(r=>{release=r;});const ran=[];let clock=1000;
 const store={async work(limit,{after}={}){return rows.filter(r=>!after||r.tenant>after).slice(0,limit);},async pending(){return [];}};
 const s=scheduler.start({store,concurrency:1,now:()=>clock,scan:async()=>{},
  run:async(tenant,kind)=>{ran.push([tenant,kind]);if(tenant==='hold')await held;}});
 return {s,ran,release,advance:ms=>{clock+=ms;},names:()=>ran.map(r=>r[0]).filter(t=>t!=='hold')};
}
describe('evaluator dispatch order: writes first, due work aged in',()=>{
 it('recovered pending marks run oldest first',async()=>{
  const l=lab({rows:[{tenant:'a',pendingAt:900,nextDueAt:null},{tenant:'b',pendingAt:100,nextDueAt:null},{tenant:'c',pendingAt:500,nextDueAt:null}]});
  try{l.s.wake('hold');await tick();l.s.recover().catch(()=>{});await tick();l.release();await tick();
   assert.deepEqual(l.names(),['b','c','a']);}finally{l.release();await l.s.close();}
 });
 it('a due cycle inside the aging bound waits behind newer writes',async()=>{
  const l=lab({rows:[{tenant:'z',pendingAt:null,nextDueAt:50}]});
  try{l.s.wake('hold');await tick();l.s.wake('w1');l.advance(5);l.s.wake('w2');await tick();l.s.recover().catch(()=>{});await tick();l.release();await tick();
   assert.deepEqual(l.names(),['w1','w2','z']);
   assert(l.ran.some(r=>r[0]==='z'&&r[1]==='due'));}finally{l.release();await l.s.close();}
 });
 it('a due cycle owed for the aging bound goes ahead of newer writes',async()=>{
  const l=lab({rows:[{tenant:'z',pendingAt:null,nextDueAt:1000-DUE_AGING_MS}]});
  try{l.s.wake('hold');await tick();l.s.wake('w1');l.advance(5);l.s.wake('w2');await tick();l.s.recover().catch(()=>{});await tick();l.release();await tick();
   assert.deepEqual(l.names(),['z','w1','w2']);}finally{l.release();await l.s.close();}
 });
 it('a repeated write keeps its place',async()=>{
  const l=lab();
  try{l.s.wake('hold');await tick();l.s.wake('A');l.advance(1);l.s.wake('B');await tick();l.advance(1);l.s.wake('A');await tick();l.release();await tick();
   assert.deepEqual(l.names(),['A','B']);}finally{l.release();await l.s.close();}
 });
 it('a younger write does not jump ahead of an older one',async()=>{
  const l=lab();
  try{l.s.wake('hold');await tick();l.s.wake('old');l.advance(10);l.s.wake('young');await tick();l.release();await tick();assert.deepEqual(l.names(),['old','young']);}finally{l.release();await l.s.close();}
 });
 it('a due wave enters the queue one batch at a time, earliest first',async()=>{
  // 150 tenants due at one instant: the first fire queues DUE_BATCH of them, the
  // remainder follows one retry interval per batch.
  const {DUE_BATCH}=scheduler;let clock=10000,id=0;const timers=new Map(),ran=[];
  const dues=Object.fromEntries(Array.from({length:150},(_,i)=>['d'+String(i).padStart(3,'0'),20000+i]));
  const store={async work(){return [];},async pending(){return [];},async dueRows({after=null,limit=64}={}){return Object.entries(dues).map(([tenant,at])=>({tenant,at})).filter(r=>!after||r.tenant>after.tenant).slice(0,limit);}};
  let releaseAll;const gate=new Promise(r=>{releaseAll=r;});
  const s=scheduler.start({store,concurrency:1,retryMs:1000,now:()=>clock,scan:async()=>{},
   setTimer(fn,delay){const key=++id;timers.set(key,{fn,at:clock+delay});return key;},clearTimer:key=>timers.delete(key),
   run:async tenant=>{ran.push(tenant);await gate;s.dueChanged(tenant,null);}});
  try{
   await s.recover();await settle(20);
   clock=20200;for(const [key,t]of [...timers])if(t.at<=clock){timers.delete(key);await t.fn();}await settle(20);
   // One running, the rest of the first batch queued: nothing past it was released.
   assert.equal(ran.length,1);assert.equal(ran[0],'d000');
   assert(s.stats().selected<=DUE_BATCH,'DUE_WAVE_RELEASED_AT_ONCE: '+s.stats().selected+' selected');
   assert([...timers.values()].some(t=>t.at===clock+1000),'the remainder waits one retry interval: '+JSON.stringify([...timers.values()].map(t=>t.at-clock))+' '+JSON.stringify(s.stats()));
  }finally{releaseAll();await s.close();}
 });
});

// A due wave larger than one batch is released in full while other work keeps settling: every
// settle re-reads the earliest due instant, and that must not push the remainder's timer later.
it('evaluator dispatch: every tenant of a due wave larger than one batch runs while writes keep settling', async () => {
 const CYCLE=20,WAVE=150,AT=100000;let clock=AT-5000,id=0,fed=0;const timers=new Map(),ran=new Map();
 const dues=Object.fromEntries(Array.from({length:WAVE},(_,i)=>['d'+String(i).padStart(3,'0'),AT]));
 const store={async work(){return [];},async pending(){return [];},async dueRows({after=null,limit=64}={}){return Object.entries(dues).map(([tenant,at])=>({tenant,at})).filter(r=>!after||r.tenant>after.tenant).slice(0,limit);}};
 const s=scheduler.start({store,concurrency:2,retryMs:1000,now:()=>clock,scan:async()=>{},
  setTimer(fn,delay){const key=++id;timers.set(key,{fn,at:clock+delay});return key;},clearTimer:key=>timers.delete(key),
  run:async(tenant,kind)=>{clock+=CYCLE;if(kind==='due'){ran.set(tenant,clock);s.dueChanged(tenant,null);}if(fed<3000)s.wake('w'+String(fed++).padStart(4,'0'));await new Promise(resolve=>setImmediate(resolve));}});
 try{
  await s.recover();s.wake('w-first');
  for(let turn=0;turn<20000&&ran.size<WAVE&&clock<AT+60000;turn++){await settle(2);const due=[...timers].filter(([,t])=>t.at<=clock);if(!due.length){if(!timers.size)break;if(fed>=3000)clock=Math.min(...[...timers.values()].map(t=>t.at));continue;}for(const [key,t]of due){timers.delete(key);t.fn();}}
  assert.equal(ran.size,WAVE,'DUE_WAVE_REMAINDER_NEVER_RELEASED: '+ran.size+' of '+WAVE+' due tenants ran');
  // Writes saturate both slots here, so the wave runs once aged: the aging bound, the wave's own
  // cycles over two slots, and one retry interval per batch.
  const late=Math.max(...ran.values())-AT,bound=DUE_AGING_MS+WAVE*CYCLE/2+Math.ceil(WAVE/scheduler.DUE_BATCH)*1000;
  assert(late<=bound,'the whole wave completes within '+bound+' ms: '+late);
 }finally{fed=3000;await s.close();}
});

// Starvation oracle (kept gate): one slot kept busy by writes (one new write is
// woken per run, so a write is always queued), cycles of CYCLE ms, and five due
// cycles owed at the start. Every due cycle completes within the aging bound
// plus the due work ahead of it and its own cycle.
function oracle(start=scheduler.start){
 const CYCLE=100,DUES=5,RUNS=1200;let clock=100000,id=0,fed=0;const timers=new Map(),done=new Map();
 const rows=Array.from({length:DUES},(_,i)=>({tenant:'due'+i,pendingAt:null,nextDueAt:clock}));
 const store={async work(limit,{after}={}){return rows.filter(r=>!after||r.tenant>after).slice(0,limit);},async pending(){return [];}};
 const s=start({store,concurrency:1,retryMs:1000,now:()=>clock,scan:async()=>{},
  setTimer(fn,delay){const key=++id;timers.set(key,{fn,at:clock+delay});return key;},clearTimer:key=>timers.delete(key),
  run:async(tenant,kind)=>{clock+=CYCLE;if(kind==='due')done.set(tenant,clock);if(fed<RUNS)s.wake('w'+String(fed++).padStart(4,'0'));await new Promise(resolve=>setImmediate(resolve));}});
 return (async()=>{
  const owed=clock;
  try{
   s.wake('w-first');await s.recover();
   for(let turn=0;turn<RUNS*4&&fed<RUNS;turn++){await settle(2);for(const [key,t]of [...timers])if(t.at<=clock){timers.delete(key);t.fn();}}
   const bound=DUE_AGING_MS+(DUES+1)*CYCLE;
   for(const row of rows){
    const at=done.get(row.tenant);
    assert(at!==undefined&&at-owed<=bound,'DUE_STARVED_BEHIND_WRITES: '+row.tenant+(at===undefined?' never ran in '+(RUNS*CYCLE)+' ms of writes':' completed '+(at-owed)+' ms after it was owed (bound '+bound+' ms)'));
   }
  }finally{fed=RUNS;await s.close();}
 })();
}
describe('evaluator dispatch: the starvation oracle',()=>{
 it('under write saturation every due cycle completes within the aging bound',()=>oracle());
 it('control: strict priority (no aging promotion) starves due cycles',async()=>{
  const file=require.resolve('../lib/pgstream/activity-scheduler'),source=fs.readFileSync(file,'utf8'),needle='at-(since.get(tenant)??at)>=DUE_AGING_MS?0:';
  assert(source.includes(needle));
  const broken={exports:{}};vm.runInThisContext('(function(require,module,exports){'+source.replace(needle,'')+'\n})',{filename:file})(require,broken,broken.exports);
  await assert.rejects(oracle(broken.exports.start),/DUE_STARVED_BEHIND_WRITES/);
 });
});
