'use strict';
// Native operation lifetime/outbox durability. Clinical output and suppression
// reader are explicit synthetic ports; adapter accepts a controlled handoff.
// This is not the shipping Socket.IO/clinical-model composition proof.
const assert=require('node:assert/strict'),crypto=require('node:crypto');
const {Pool}=require('pg');
const baseline=require('./support/postgres-baseline'),connect=require('../lib/storage/postgres-connection');
const scope=require('../lib/storage/tenant-scope'),contexts=require('../lib/server/serve/evaluator-job-context');
const start=require('../lib/server/serve/evaluator-runtime'),coordinate=require('../lib/server/serve/evaluator-consumers').coordinate;
const {optInSuite}=require('./support/opt-in');
const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222';
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn){for(let i=0;i<2000;i++){if(await fn())return;await delay(5);}assert.fail('NATIVE_SCHEDULER_PROGRESS_TIMEOUT');}
function heldBody(){let release;const promise=new Promise(resolve=>{release=resolve;});return{promise,release,entered:false};}
optInSuite(!!process.env.NS_TEST_POSTGRES_ADMIN_URI,'NS_TEST_POSTGRES_ADMIN_URI')('native trusted evaluator jobs with one physical lifetime client',function(){
 this.timeout(60000);
 let lab,admin,pool,window,connection,release,runtime,consumers,oldMode,clinicalJobs,deliveryJobs,lifetimeRole,workerRole;
 const effects=[];let requested=false,paused=false,allowTimers=true;
 let clinicalHold,deliveryHold;
 before(async function(){
  // A database from the baseline; the lifetime client is an api login and the outbox worker an evaluator login.
  lab=await baseline.open();admin=lab.admin;
  const urls={lifetime:await lab.login('api'),worker:await lab.login('evaluator')};
  lifetimeRole=lab.roleOf(urls.lifetime);workerRole=lab.roleOf(urls.worker);
  await admin.query("INSERT INTO nightscout.tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES ($1,17,'active',1),($2,19,'active',1)",[A,B]);
  oldMode=scope.getTenancyMode();scope.setTenancyMode('multi');
  pool=new Pool({connectionString:urls.lifetime,max:1,connectionTimeoutMillis:1000});
  window=require('../lib/tenant-lifecycle/operation-window').create({locks:[{tenant:A,key:'17'},{tenant:B,key:'19'}],pool});
  await window.ready();release=connect.installOperationWindow(window);
  clinicalJobs=contexts.create('clinical');deliveryJobs=contexts.create('delivery');
  connection=await connect({connectionString:urls.worker,max:1,statement_timeout:2000});
  const store=require('../lib/tenant-notifications/postgres')({connection,maxRows:10,maxBytes:65536});
  const current=async tenant=>({tenant,identity:'a'.repeat(64),env:{settings:{heartbeat:1}}});
  const activity={check:async()=>({eligible:!paused,code:paused?'PAUSED':null,state:{paused,suspended:false}})};
  const result=()=>({tenant:A,checkpoint:0,now:Date.now(),emitted:[],requested:requested?[{kind:'notify',title:'Synthetic alarm',message:'Synthetic details',level:1,group:'default',plugin:{name:'synthetic'}}]:[],properties:{requested}});
  const evaluate=async()=>{const hold=clinicalHold;if(hold){hold.entered=true;await hold.promise;}return result();};
  runtime=await start({tenants:[A],operationWindow:window,jobContext:clinicalJobs,readCurrent:current,activity,
   create:async()=>({evaluate,evaluateTime:evaluate,close(){}}),
   recoveryIntervalMs:60000,timeIntervalMs:20,setTimer:(fn,ms)=>setTimeout(()=>{if(allowTimers)fn();},ms),schedule:()=>({}),cancel(){}});
  // Discovery mode (the only mode, R3 2026-11-30) with no outstanding mark and
  // unfired discovery timers: delivery runs on explicit hints and wakes only.
  consumers=coordinate({discovery:{admit:async()=>true,pending:async()=>[],deadlines:async()=>[],acknowledge:async()=>{}},tenants:[A],operationWindow:window,jobContext:deliveryJobs,current:runtime.last,currentConfig:current,isCurrent:runtime.isCurrent,store,
   reader:{read:async()=>{const hold=deliveryHold;if(hold){hold.entered=true;await hold.promise;}return[];},allows:async()=>true},adapter:{id:'native-controlled',send(request,callback){
    admin.query('SELECT state FROM nightscout.tenant_notification_requests WHERE request_id=$1',[request.id]).then(({rows})=>{
     assert.equal(rows.length,1,'INTENT_VISIBLE_OUTSIDE_WORKER_TRANSACTION_BEFORE_HANDOFF');
     assert.equal(rows[0].state,'attempting');effects.push(request);callback(null,{accepted:true,receipt:null,clearedRequestIds:[]});
    }).catch(error=>callback(error));
   }},activity,
   maxRows:10,maxBytes:65536,maxPayloadBytes:10000,maxInflight:1,attemptTimeoutMs:1000,retryDelayMs:1,pollIntervalMs:60000,retryIntervalMs:60000,delay:()=>({}),undelay(){}});
  consumers.start();await consumers.flush(A);
 });
 after(async function(){
  const errors=[];
  for(const close of [()=>consumers?.close(),()=>runtime?.close(),()=>connection?.end(),()=>release?.(),()=>window?.close(),()=>pool?.end(),()=>lab?.close()]){
   try{await close();}catch(error){errors.push(error);}
  }
  clinicalJobs?.close();deliveryJobs?.close();if(oldMode)scope.setTenancyMode(oldMode);
  if(errors.length)throw new globalThis.AggregateError(errors,'Native scheduler fixture cleanup failed');
 });
 it('commits revision intents and accepted handoffs, repeats, and makes time-only progress without writes',async function(){
  requested=true;
  // The commit hint is the composition's wake for each changed output.
  const hinted=async target=>{await consumers.hint(A);return effects.length>target;};
  await until(()=>hinted(0));
  const first=effects.length;
  await until(()=>hinted(first));
  const rows=(await admin.query('SELECT state,accepted_at FROM nightscout.tenant_notification_requests')).rows;
  assert(rows.some(row=>row.state==='accepted'&&row.accepted_at),'ACTUAL_DURABLE_ACCEPTED_HANDOFF');
  assert(runtime.health([A]).tenants[0].progress.completedTimeCycles>=2);
  assert.equal(pool.totalCount,1,'ONE_PHYSICAL_LIFETIME_CLIENT');
  const sessions=(await admin.query("SELECT usename,count(*)::integer AS count FROM pg_stat_activity WHERE datname=current_database() AND usename = ANY($1) GROUP BY usename ORDER BY usename",[[lifetimeRole,workerRole]])).rows;
  assert.deepEqual(sessions,[lifetimeRole,workerRole].sort().map(usename=>({usename,count:1})));
  console.log('NATIVE_JOB_BACKENDS '+JSON.stringify({lifetimePoolMax:1,outboxPoolMax:1,sessions}));
  // A waiter is normal while the due timer and consumer share this one
  // physical client. Real completion and nested admission, rather than a
  // transient waitingCount==0 sample, discriminate a pool-slot deadlock.
  allowTimers=false;await runtime.tick(A);await consumers.flush(A);
  const completed=runtime.health([A]).tenants[0].progress.completedAcquisitions;
  await window.run(A,async()=>{
   await Promise.all([runtime.acquire(A),runtime.acquire(A)]);
   await Promise.all([runtime.acquire(A),runtime.wake(A)]);
   await Promise.all([runtime.acquire(A),runtime.backstop([A])]);
   await Promise.all([consumers.wake(A),consumers.wake(A)]);
   assert.equal(runtime.health([A]).tenants[0].progress.completedAcquisitions,completed,'BORROWED_RUNTIME_CALLS_GET_NO_FRESH_CREDIT');
   await window.run(A,async()=>{await delay(2);window.assertCurrent(A);});
  });
  await assert.rejects(window.run(B,()=>runtime.acquire(A)),/LIFECYCLE_WINDOW_SCOPE_INVALID/);
  let ownedRuntime,ownedDelivery,ownedResults;
  clinicalHold=heldBody();deliveryHold=heldBody();
  try {
   await window.run(A,async()=>{
    ownedRuntime=clinicalJobs.run(()=>runtime.tick(A));await until(()=>clinicalHold.entered);
    await assert.rejects(runtime.acquire(A),{code:'EVALUATOR_JOB_PARENT_BUSY'});
    clinicalHold.release();await ownedRuntime;clinicalHold=null;
    ownedDelivery=deliveryJobs.run(()=>consumers.wake(A));await until(()=>deliveryHold.entered);
    await assert.rejects(consumers.wake(A),{code:'EVALUATOR_JOB_PARENT_BUSY'});
   });
  } finally {
   clinicalHold?.release();deliveryHold?.release();
   ownedResults=await Promise.allSettled([ownedRuntime,ownedDelivery]);clinicalHold=null;deliveryHold=null;
  }
  // Cleanup settles every job even after a primary assertion fails. On the
  // positive path, both owned jobs must succeed; settlement is not success.
  for(const outcome of ownedResults)if(outcome.status==='rejected')throw outcome.reason;
  allowTimers=true;await runtime.tick(A);
 });
 it('refuses fresh suspended jobs and paused delivery, then resumes through fresh admission',async function(){
  allowTimers=false;
  paused=true;await runtime.tick(A);await consumers.wake(A);
  assert.equal(runtime.health([A]).tenants[0].activity.paused,true);
  await admin.query("UPDATE nightscout.tenant_lifecycle_windows SET phase='suspended',claim_id=$2,artifact_digest=repeat('a',64) WHERE tenant_id=$1",[A,crypto.randomUUID()]);
  // New application work observes the committed suspended phase.
  paused=false;await runtime.acquire(A);await consumers.wake(A);
  assert.equal(runtime.health([A]).tenants[0].code,'EVALUATOR_WINDOW_REFUSED');
  assert.equal(consumers.health([A]).tenants[0].code,'EVALUATOR_CONSUMER_REFUSED');
  await runtime.invalidateTenant(A);await consumers.invalidateTenant(A);
  await admin.query("UPDATE nightscout.tenant_lifecycle_windows SET phase='active',claim_id=NULL,artifact_digest=NULL,generation=generation+1 WHERE tenant_id=$1",[A]);
  await runtime.acquire(A);await consumers.wake(A);
  assert.equal(runtime.health([A]).tenants[0].code,null);
  let late;await window.run(A,()=>{late=new Promise(resolve=>setTimeout(()=>resolve(window.run(A,()=>assert.fail('late application work'))),5));late.catch(()=>{});});
  await assert.rejects(late,/LIFECYCLE_WINDOW_SCOPE_INVALID/);
  let lateAcquire;await window.run(A,()=>{lateAcquire=new Promise(resolve=>setTimeout(()=>resolve(runtime.acquire(A)),5));lateAcquire.catch(()=>{});});
  await assert.rejects(lateAcquire,/LIFECYCLE_WINDOW_SCOPE_INVALID/);
  let lateWake;await window.run(A,()=>{lateWake=new Promise(resolve=>setTimeout(()=>resolve(consumers.wake(A)),5));lateWake.catch(()=>{});});
  await assert.rejects(lateWake,/LIFECYCLE_WINDOW_SCOPE_INVALID/);
  paused=true;await runtime.tick(A);await runtime.invalidateTenant(A);await consumers.invalidateTenant(A);
  await admin.query("UPDATE nightscout.tenant_lifecycle_windows SET phase='suspended',claim_id=$2,artifact_digest=repeat('a',64) WHERE tenant_id=$1",[A,crypto.randomUUID()]);

  await window.run(B,()=>window.assertCurrent(B));
 });
});
