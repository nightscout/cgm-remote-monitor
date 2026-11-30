'use strict';
const assert=require('node:assert/strict');
const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222';
// Registry admission is demand admission (registry-demand.test.js); the polled
// set's follow hooks were removed with fixed-roster mode (R3, C7(5)).
describe('dynamic worker rosters',function(){
  it('adds and removes empty evaluator/realtime/feed rosters while static empty contracts still refuse',async function(){
    const evalFactory=require('../lib/server/serve/evaluator-runtime'),rtFactory=require('../lib/server/realtime/runtime');
    const tenants=new Map(),evaluated=[],frames=[];
    const current=async tenant=>tenants.has(tenant)?{tenant,identity:'a'.repeat(64)}:null;
    const evaluator=await evalFactory({tenants:[],dynamic:true,maxTenants:2,externalRecovery:true,recoveryIntervalMs:100,timeIntervalMs:100,
      schedule:()=>null,cancel:()=>{},setTimer:()=>null,clearTimer:()=>{},readCurrent:current,
      create:async ctx=>({evaluate:async()=>{evaluated.push(ctx.tenant);return {checkpoint:1,signature:{stamp:1,deleted:0}};},evaluateTime:async()=>({checkpoint:1}),close:()=>{}})});
    const realtime=await rtFactory({maxTenants:2,readCurrent:current,
      create:ctx=>({acquire:async()=>({checkpoint:1,frame:{tenant:ctx.tenant}})}),fanout:async row=>frames.push(row.tenant)});
    try{tenants.set(A,true);evaluator.addTenant(A);realtime.addTenant(A);await evaluator.acquire(A);await realtime.refresh(A);assert.deepEqual(evaluated,[A]);assert.deepEqual(frames,[A]);
      await evaluator.removeTenant(A);await realtime.removeTenant(A);assert.equal(evaluator.last(A),null);assert.equal(realtime.last(A),null);assert.equal(evaluator.health().tenants.length,0);assert.equal(realtime.probe().configured,0);}
    finally{await evaluator.close();await realtime.close();}
    await assert.rejects(evalFactory({tenants:[],readCurrent:current,create:async()=>{},recoveryIntervalMs:1,timeIntervalMs:1}),/Explicit/);
  });
  it('gives a newly added evaluator its own watchdog age',async function(){
    let at=100000;const runtime=await require('../lib/server/serve/evaluator-runtime')({tenants:[],dynamic:true,externalRecovery:true,recoveryIntervalMs:100,timeIntervalMs:100,now:()=>at,
      schedule:()=>null,cancel:()=>{},setTimer:()=>null,clearTimer:()=>{},readCurrent:async tenant=>({tenant,identity:'a'.repeat(64)}),
      create:async()=>({evaluate:async()=>({checkpoint:1,signature:{stamp:1,deleted:0}}),evaluateTime:async()=>({checkpoint:1}),close:()=>{}})});
    try{runtime.addTenant(A);runtime.addTenant(B);await runtime.acquire(A);await runtime.acquire(B);assert.ok(runtime.last(A));assert.ok(runtime.last(B));assert.ok(runtime.health().tenants.every(t=>t.evaluatedAgeMs===0));}
    finally{await runtime.close();}
  });
});
