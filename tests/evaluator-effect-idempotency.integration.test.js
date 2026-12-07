'use strict';
// Native effect-idempotency causal discriminator. Actual runtime/producer/
// outbox/window and clinical view rules; fixed synthetic clinical output and
// suppression ports isolate a fresh-owner unavailable-model warm barrier.
// The original shipping two-to-three failure is recorded separately.
const assert=require('node:assert/strict');
const {Pool}=require('pg');
const baseline=require('./support/postgres-baseline'),connect=require('../lib/storage/postgres-connection');
const scope=require('../lib/storage/tenant-scope'),contexts=require('../lib/server/serve/evaluator-job-context');
const start=require('../lib/server/serve/evaluator-runtime'),coordinate=require('../lib/server/serve/evaluator-consumers').coordinate;
const {optInSuite}=require('./support/opt-in');
const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222';
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn){for(let i=0;i<2000;i++){if(await fn())return;await delay(5);}assert.fail('NATIVE_SCHEDULER_PROGRESS_TIMEOUT');}
optInSuite(!!process.env.NS_TEST_POSTGRES_ADMIN_URI,'NS_TEST_POSTGRES_ADMIN_URI')('native evaluator unavailable-model effect idempotency',function(){
 this.timeout(60000);
 let lab,admin,pool,window,connection,release,oldMode;
 const effects=[],workers=[];let clock,store,clinical;
 const at=Date.UTC(2026,10,12,12),identity='a'.repeat(64);
 before(async function(){
  // A database from the baseline; the lifetime client is an api login and the outbox worker an evaluator login.
  lab=await baseline.open();admin=lab.admin;
  const urls={lifetime:await lab.login('api'),worker:await lab.login('evaluator')};
  await admin.query("INSERT INTO nightscout.tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES ($1,17,'active',1),($2,19,'active',1)",[A,B]);
  oldMode=scope.getTenancyMode();scope.setTenancyMode('multi');
  pool=new Pool({connectionString:urls.lifetime,max:2,connectionTimeoutMillis:1000});
  window=require('../lib/tenant-lifecycle/operation-window').create({locks:[{tenant:A,key:'17'},{tenant:B,key:'19'}],pool});
  await window.ready();release=connect.installOperationWindow(window);
  connection=await connect({connectionString:urls.worker,max:1,statement_timeout:2000});
  store=require('../lib/tenant-notifications/postgres')({connection,maxRows:10,maxBytes:65536});
  clinical=clinicalOutput();
 });
 after(async function(){
  const errors=[];
  for(const close of [()=>closeWorkers(),()=>connection?.end(),()=>release?.(),()=>window?.close(),()=>pool?.end(),()=>lab?.close()]){
   try{await close();}catch(error){errors.push(error);}
  }
  if(oldMode)scope.setTenancyMode(oldMode);
  if(errors.length)throw new globalThis.AggregateError(errors,'Native scheduler fixture cleanup failed');
 });
 async function closeWorkers(){
  const owned=workers.splice(0);for(const worker of owned)worker.release?.();
  await Promise.all(owned.map(async worker=>{await worker.consumer?.close();await worker.runtime?.close();worker.clinicalJobs.close();worker.deliveryJobs.close();}));
 }
 beforeEach(async function(){clock=at;effects.length=0;await admin.query('TRUNCATE nightscout.tenant_notification_requests,nightscout.tenant_notification_heads,nightscout.tenant_notification_state');});
 afterEach(closeWorkers);
 function latch(){let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};}
 function clinicalOutput(){
 const environment=require('../lib/server/tenant-app/environment')({settings:{enable:['bgnow','delta','direction','simplealarms']}});
 const view=require('../lib/data/views')(environment,{language:require('../lib/language')(),levels:require('../lib/levels'),moment:require('moment-timezone')});
 const ddata=require('../lib/data/ddata')();ddata.lastUpdated=at;ddata.sgvs=[{_id:'synthetic',mgdl:400,mills:at-1000,type:'sgv',direction:'Flat'}];
 return Object.freeze({checkpoint:7,progress:'current-snapshot',signature:{stamp:7,deleted:0},...view.evaluateCycle({now:at,ddata}),due:{dueAt:Infinity,reason:'none',slow:[]}});
 }
 async function worker({barrier}={}){
  const w={clinicalJobs:contexts.create('clinical'),deliveryJobs:contexts.create('delivery'),release:()=>barrier?.resolve()};workers.push(w);
  const current=async tenant=>({tenant,identity,env:{settings:{heartbeat:60}}});
  w.runtime=await start({tenants:[A],operationWindow:window,jobContext:w.clinicalJobs,readCurrent:current,
   create:async()=>{if(barrier)await barrier.promise;return{evaluate:async()=>({...clinical,now:clock}),evaluateTime:async()=>({...clinical,now:clock}),close(){}};},
   recoveryIntervalMs:1000000,timeIntervalMs:1000000,schedule:()=>({}),cancel(){},now:()=>clock,
   ...(barrier?{boot:'serve',bootConcurrency:1}:{})});
  // Discovery mode (the only mode, R3 2026-11-30): A's durable notification mark
  // is outstanding at each fresh owner; discovery timers are not fired.
  w.consumer=coordinate({discovery:{admit:async()=>true,pending:async()=>[{tenant:A}],deadlines:async()=>[],acknowledge:async()=>{}},tenants:[A],operationWindow:window,jobContext:w.deliveryJobs,current:w.runtime.last,currentConfig:current,isCurrent:w.runtime.isCurrent,store,
   reader:{read:async()=>[],allows:async()=>true},adapter:{id:'native-effect',send(request,callback){effects.push(request);callback(null,{accepted:true,receipt:null,clearedRequestIds:[]});}},
   now:()=>clock,maxRows:10,maxBytes:65536,maxPayloadBytes:10000,maxInflight:1,attemptTimeoutMs:1000,retryDelayMs:1,pollIntervalMs:1000000,retryIntervalMs:1000000,delay:()=>({}),undelay(){}});
  w.start=async()=>{w.consumer.start();await w.consumer.recover();await w.consumer.flush(A);};
  return w;
 }
 async function snapshot(){return{requests:(await admin.query('SELECT request_id,state,payload,origin,created_at,accepted_at FROM nightscout.tenant_notification_requests ORDER BY created_at,request_id')).rows,
  producer:(await admin.query('SELECT producer FROM nightscout.tenant_notification_state WHERE tenant_id=$1',[A])).rows[0]?.producer};}
 const contract=require('../lib/tenant-notifications/contract');
 function trace(label,s){console.log('NATIVE_EFFECT_CAUSE '+JSON.stringify({label,clock,repeatAt:s.producer?.repeatAt??null,hasOutput:!!s.producer?.output,requests:s.requests.map(r=>({request:r.request_id,state:r.state,origin:r.origin,created:Number(r.created_at),accepted:r.accepted_at===null?null:Number(r.accepted_at),effectDigest:contract.effectIdentity(r.payload),clear:!!r.payload.clear}))}));}
 async function initial(){const first=await worker();await first.start();const saved=await snapshot();assert.equal(saved.requests.length,1);assert.equal(saved.requests[0].state,'accepted');await first.consumer.close();await first.runtime.close();return saved;}
 it('retains one accepted logical effect when identical fresh-owner recovery has no unavailable-model observation',async function(){
  const before=await initial();clock+=4438;const next=await worker();await next.start();const after=await snapshot();trace('no-gap',after);
  assert.equal(after.requests.length,before.requests.length);assert.equal(after.producer.repeatAt,before.producer.repeatAt);
 });
 it('refuses an early repeat after real producer observes a held fresh-owner model unavailable',async function(){
  const before=await initial(),barrier=latch();clock+=1000;const next=await worker({barrier});assert.equal(next.runtime.health([A]).tenants[0].ready,false);
  await next.start();const unavailable=await snapshot();trace('unavailable-model',unavailable);assert.deepEqual(unavailable.producer.output,before.producer.output);
  clock=at+4438;barrier.resolve();await until(()=>next.runtime.health([A]).tenants[0].ready);await next.consumer.hint(A);await next.consumer.flush(A);const after=await snapshot();trace('identical-recovery-before-deadline',after);
  assert.deepEqual(after.producer.output,before.producer.output,'IDENTICAL_COMMITTED_CLINICAL_OUTPUT');
  const missingClockOrigin=contract.digest(JSON.stringify(['producer-transition-v2',['repeat',after.producer.output,null],0]));
  console.log('NATIVE_EFFECT_ORIGIN_MATCH '+JSON.stringify({missingClockOrigin,matched:after.requests.filter(row=>row.origin===missingClockOrigin).length,lifetimeClients:pool.totalCount}));
  assert(after.requests.every(r=>r.state==='accepted'&&!r.payload.clear));assert(after.requests.every(r=>contract.sameEffect(r.payload,before.requests[0].payload)));
  assert.equal(after.requests.length,before.requests.length,'NATIVE_IDENTICAL_RECOVERY_MUST_NOT_CREATE_EARLY_REPEAT');assert.equal(after.producer.repeatAt,before.producer.repeatAt);
 });
 it('still accepts exactly one genuine due repeat after the unavailable-model gap',async function(){
  const before=await initial(),barrier=latch();clock+=1000;const next=await worker({barrier});await next.start();
  // The model becomes ready: the commit hint (onCommit -> hint) wakes delivery.
  clock=before.producer.repeatAt;barrier.resolve();await until(()=>next.runtime.health([A]).tenants[0].ready);await next.consumer.hint(A);await next.consumer.flush(A);const after=await snapshot();trace('genuine-due-recovery',after);
  assert.equal(after.requests.length,2);assert(after.requests.every(r=>r.state==='accepted'));assert.equal(after.producer.repeatAt,clock+60000);
 });
});
