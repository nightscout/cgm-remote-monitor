'use strict';
// Known committed activity owns work. No healthy idle discovery interval.
// Completed-output delivery is realtime's obligation (lib/pgstream/output-wake.js
// sends the disposable hint); this scheduler owns clinical work only.
//
// One timing setting, NS_EVALUATOR_RETRY_MS (default 1000 ms, 1 to FAIL_CAP_MS):
// how long a refused, failed or not-admitted tenant waits before it is
// considered again. Its ceiling keeps the failure backoff at most 36 s at any
// setting, inside the 120 s clinical deadline (C2(3)); a larger value is refused.
// A tenant that is not admitted (removed, not yet registered, another
// member's) is set aside only until then and re-checked on the next due or
// recovery read: nothing excluded outlives one retry interval. Recovery
// pages by cursor and sends no exclusion; the earliest-due read excludes only
// work in flight and refusals of the last interval, never the roster. A batch is one store page
// (PAGE, the store's work() bound).
// Dispatch order (one path, ruling Q1 of the round-5 delta, 2026-11-30; it
// replaces the NS_EVALUATOR_ORDER switch, C8(2)): write-driven work (every kind
// but 'due': a write's hint, a sweep or recovery find, a completion that left
// input owed) is dispatched ahead of time-only work ('due'), each class oldest
// first by when its work became owed. A 'due' cycle owed for DUE_AGING_MS or
// longer is promoted: work of either class owed that long goes first, oldest
// first, so an overdue alarm never starves behind writes (INC-C2): it is
// dispatched within the aging bound plus the aged work ahead of it, inside the
// 120 s clinical deadline (C2(10)).
// A due instant releases its overdue tenants DUE_BATCH at a time; an overdue
// remainder waits DUE_BATCH_GAP_MS per batch, so a wave of due instants
// enters the queue spread rather than at once. Constants, not settings (C3(6)):
// the spacing does not follow the retry interval (review R5-EV S2).
// A run that fails is retried with bounded backoff: retryMs, doubling per
// consecutive failure of that tenant, to a cap of FAIL_CAP_MS (never below
// retryMs), each wait jittered both ways by up to 20% (maintainer ruling
// 2026-11-30, D6 H9; a constant spread) but never below retryMs, so tenants
// failing together do not return together. 1, 2, 4, 8, 16, 30, 30 s nominal
// (at most 36 s): a transient failure is retried within 36 s of its cause
// clearing, under a third of the 120 s clinical deadline, and a persistent one costs at most two attempts a minute instead
// of sixty. One log line enters a failure and one leaves it, never one per
// retry; success resets the tenant's count. No setting: the existing retry
// interval is the first step.
const PAGE=64,FAIL_CAP_MS=30000,FAIL_SPREAD=0.2,DUE_AGING_MS=30000,DUE_BATCH=PAGE,DUE_BATCH_GAP_MS=1000,RETRY_MAX_MS=FAIL_CAP_MS;
const failureBackoff=(attempt,retryMs,capMs,random=Math.random)=>{const base=Math.min(Math.max(capMs,retryMs),retryMs*2**Math.min(attempt-1,20));return Math.max(1,retryMs,Math.ceil(base*(1-FAIL_SPREAD+2*FAIL_SPREAD*random())));};
const failureCode=error=>{const ok=value=>typeof value==='string'&&/^[A-Z][A-Z0-9_]{2,63}$/.test(value);return ok(error?.code)?error.code:ok(error?.message)?error.message:'OTHER';};
function retryDelay(source=process.env){const raw=source.NS_EVALUATOR_RETRY_MS;if(raw===undefined||raw==='')return 1000;if(!/^[1-9][0-9]{0,4}$/.test(raw)||Number(raw)>RETRY_MAX_MS)throw new TypeError('invalid NS_EVALUATOR_RETRY_MS: a whole number from 1 to '+RETRY_MAX_MS+' is required');return Number(raw);}
// Spike S1: sweepMs (optional) adds a periodic sweep over pending rows only
// (store.pending, the partial pending index). Hints are never the guarantee:
// a write whose hint was lost is found within one sweep interval.
function start({store,scan,run,bind=fn=>fn,setTimer=setTimeout,clearTimer=clearTimeout,now=Date.now,concurrency=2,onPending=()=>{},admits=()=>true,admitRecovered,retryMs=retryDelay(),sweepMs,backoffCapMs=FAIL_CAP_MS,random=Math.random,log=console,metrics={cycleFailure(){}}}){
 if(sweepMs!==undefined&&(!Number.isSafeInteger(sweepMs)||sweepMs<1||sweepMs>600000||typeof store.pending!=='function'))throw new TypeError('Bounded evaluator sweep interval required');
 if(!Number.isSafeInteger(retryMs)||retryMs<1||retryMs>RETRY_MAX_MS)throw new TypeError('Bounded evaluator retry interval required');
 const failing=new Map(),queued=new Map(),active=new Map(),prepared=new Map(),retryAt=new Map(),since=new Map();
 // The class of queued work: 0 owed for DUE_AGING_MS or longer (a promoted due
 // cycle, or a write as late), 1 write-driven, 2 due.
 const rank=([tenant,kind],at)=>at-(since.get(tenant)??at)>=DUE_AGING_MS?0:kind==='due'?2:1;
 const before=(a,b,at)=>rank(a,at)-rank(b,at)||(since.get(a[0])??Infinity)-(since.get(b[0])??Infinity);
 const byPriority=entries=>{const at=now();return entries.slice().sort((a,b)=>before(a,b,at));};
 const enqueue=(tenant,kind,at=now())=>{const prior=since.get(tenant);if(prior===undefined||at<prior)since.set(tenant,at);if(kind==='due'&&(queued.has(tenant)||prepared.has(tenant)))return;prepared.delete(tenant);queued.set(tenant,kind);};
 const clinicalDelay=()=>{if(prepared.size)return 0;const waiting=[...queued.keys()].filter(tenant=>!active.has(tenant));return waiting.length?Math.max(0,Math.min(...waiting.map(tenant=>retryAt.get(tenant)??now()))-now()):null;};
 const armClinical=()=>{const delay=clinicalDelay();if(delay!==null)timer('clinical',drain,delay);};
 // Queued work that ranks ahead of everything already scanned is scanned next.
 const ready=(tenant,at)=>!active.has(tenant)&&(deferredNow.get(tenant)??0)<=at&&(retryAt.get(tenant)??0)<=at;
 const ahead=()=>{const at=now();let best=null;for(const entry of prepared)if(best===null||before(entry,best,at)<0)best=entry;return [...queued].filter(entry=>ready(entry[0],at)&&before(entry,best,at)<0);};
 let deferredNow=new Map();
 const later=tenant=>retryAt.set(tenant,now()+retryMs);
 // A failed run: count it, log the entry once, wait longer each time.
 const fail=(tenant,error)=>{
  const code=failureCode(error),prior=failing.get(tenant),state=prior??{attempts:0,since:now()};
  state.attempts++;state.code=code;failing.set(tenant,state);
  const wait=failureBackoff(state.attempts,retryMs,backoffCapMs,random);retryAt.set(tenant,now()+wait);
  try{metrics.cycleFailure(code);}catch{/* a metric or log failure never fails the run */}
  if(!prior)try{log.warn('evaluator tenant '+tenant+' entered failure: code='+code+(code==='OTHER'?' class='+(error?.name||typeof error):'')+' attempt=1 retry_ms='+wait);}catch{/* a metric or log failure never fails the run */}
 };
 const recovered=tenant=>{const state=failing.get(tenant);if(!state)return;failing.delete(tenant);try{log.warn('evaluator tenant '+tenant+' recovered after '+state.attempts+' failed attempts over '+(now()-state.since)+' ms (last code='+state.code+')');}catch{/* a metric or log failure never fails the run */}};
 const waiting=()=>{const at=now(),out=[];for(const [tenant,until]of retryAt){if(until>at)out.push(tenant);else if(!queued.has(tenant))retryAt.delete(tenant);}return out;};
 let closed=false,clinical=null,clinicalTimer=null,clinicalTimerAt=null,dueTimer=null,dueTimerAt=null,recoveryTimer=null,recoveryCursor=null;
 // B2 (round-5 rulings; C3(9)): the slice is the only writer of its tenants'
 // due instants (typed-checkpoint complete) and of their eligibility
 // (observation), so memory is authoritative: the earliest due comes from a
 // map and a min-heap kept from what the store reports writing (watchDue),
 // and durable state is read only at start (dueRows, a K change or takeover
 // is a start) and on doubt (dueUnknown: one primary-key witness read). A due
 // instant that fires dispatches its overdue tenants from memory; the pending
 // sweep (sweepMs) stays the guarantee for lost hints.
 const dues=new Map(),heap=[];let dueSeq=0,loaded=false,loading=null,unknownTimer=null;const unknown=new Set();
 const less=(a,b)=>a[0]<b[0]||a[0]===b[0]&&a[2]<b[2];
 const push=entry=>{heap.push(entry);let i=heap.length-1;while(i>0){const p=(i-1)>>1;if(!less(heap[i],heap[p]))break;[heap[i],heap[p]]=[heap[p],heap[i]];i=p;}};
 const pop=()=>{const top=heap[0],last=heap.pop();if(heap.length){heap[0]=last;let i=0;for(;;){const l=2*i+1,r=l+1;let m=i;if(l<heap.length&&less(heap[l],heap[m]))m=l;if(r<heap.length&&less(heap[r],heap[m]))m=r;if(m===i)break;[heap[i],heap[m]]=[heap[m],heap[i]];i=m;}}return top;};
 const live=entry=>dues.get(entry[1])?.seq===entry[2];
 // When each tenant's due was last set: a durable read that started earlier
 // (the start load, a witness) does not overwrite it.
 const changes=new Map();
 const changedSince=(tenant,seq)=>(changes.get(tenant)??0)>seq;
 // A tenant's due instant as last written; null or undefined removes it.
 function setDue(tenant,at){
  const seq=++dueSeq;
  if(!loading&&!unknown.size&&changes.size>4*dues.size+1024)changes.clear();
  changes.set(tenant,seq);
  if(at===null||at===undefined||!Number.isFinite(at)){dues.delete(tenant);return;}
  dues.set(tenant,{at,seq});push([at,tenant,seq]);
  if(heap.length>2*dues.size+64){heap.length=0;for(const [id,row]of dues)push([row.at,id,row.seq]);}
 }
 function dueChanged(tenant,at){if(closed)return;unknown.delete(tenant);setDue(tenant,at);if(loaded)due().catch(()=>{});}
 // The earliest live due instant of a tenant not excluded, from memory.
 function earliest(exclude){
  while(heap.length&&!live(heap[0]))pop();
  const skipped=[];let found=null;
  while(heap.length){const top=heap[0];if(!live(top)){pop();continue;}if(exclude.has(top[1])){skipped.push(pop());continue;}found=top[0];break;}
  for(const entry of skipped)push(entry);
  return found;
 }
 // Start: every owned due row, by keyset. A write reported meanwhile wins.
 function load(){
  if(loaded)return Promise.resolve();
  if(loading)return loading;
  loading=(async()=>{
   if(typeof store.dueRows==='function'){
    const from=dueSeq,read=new Map();let after=null;
    do{const rows=await store.dueRows({after,limit:PAGE});for(const row of rows)read.set(row.tenant,row.at);after=rows.length===PAGE?rows[rows.length-1]:null;}while(after&&!closed);
    for(const [tenant,at]of read)if(!changedSince(tenant,from))setDue(tenant,at);
   }
   loaded=true;
  })().finally(()=>{loading=null;});
  return loading;
 }
 // Doubt about a tenant's durable due (a completion whose outcome is not
 // known): re-read its row by primary key.
 function dueUnknown(tenant){if(closed)return;unknown.add(tenant);if(!unknownTimer)resync(0);}
 function resync(delay){unknownTimer=setTimer(bind(()=>{unknownTimer=null;(async()=>{
  if(typeof store.witness!=='function'){unknown.clear();return;}
  const list=[...unknown].slice(0,128),from=dueSeq;list.forEach(tenant=>unknown.delete(tenant));
  try{for(const row of await store.witness(list))if(!changedSince(row.tenant,from))setDue(row.tenant,row.durable&&row.durable.enabled!==false?row.durable.nextDueAt:null);}
  catch{list.forEach(tenant=>unknown.add(tenant));resync(retryMs);return;}
  if(unknown.size)resync(0);
  due().catch(()=>{});
 })().catch(()=>{});}),delay);unknownTimer?.unref?.();}
 const watching=typeof store.watchDue==='function'?store.watchDue({changed:dueChanged,unknown:dueUnknown}):null;
 // The start load: on the first recover() or due(). A failed load is retried by recover().
 const startLoad=()=>{if(!loaded&&!loading)load().then(()=>due(),()=>{scheduleRecovery(retryMs);}).catch(()=>{});};
 const counters={batches:0,selected:0,maxBatch:0,retries:0};
 function timer(kind,fn,delay){if(closed)return;if(clinicalTimer){if(clinicalTimerAt<=now()+delay)return;clearTimer(clinicalTimer);}clinicalTimerAt=now()+delay;const value=setTimer(bind(()=>{clinicalTimer=null;clinicalTimerAt=null;fn().catch(()=>{});}),delay);value?.unref?.();clinicalTimer=value;}
 function wake(tenant,kind='clock'){if(closed||!admits(tenant))return;if(!failing.has(tenant))retryAt.delete(tenant);enqueue(tenant,kind);timer('clinical',drain,0);}
 // Completions change at most their own tenant's due instant (dueChanged);
 // the earliest is read from memory whenever work settles.
 function refreshDue(){due().catch(()=>{});}
 // Arm one timer at the earliest due instant of a tenant not in flight, not
 // already queued and not set aside; an overdue one (the remainder of a
 // batch) waits DUE_BATCH_GAP_MS.
 function due(){
  if(closed)return Promise.resolve();
  if(!loaded){startLoad();return Promise.resolve();}
  const at=earliest(new Set([...active.keys(),...waiting(),...queued.keys(),...prepared.keys()]));
  const fireAt=at===null?null:now()+Math.min(2147483647,Math.max(at<=now()?DUE_BATCH_GAP_MS:0,Math.ceil(at-now())));
  // A timer that fires no later is kept: an overdue remainder re-read on every
  // settle would otherwise move its own timer one retry interval later each time.
  if(dueTimer&&fireAt!==null&&dueTimerAt<=fireAt)return Promise.resolve();
  if(dueTimer)clearTimer(dueTimer);dueTimer=null;dueTimerAt=null;
  if(fireAt!==null){dueTimerAt=fireAt;dueTimer=setTimer(bind(()=>{dueTimer=null;dueTimerAt=null;fireDue().catch(()=>{});}),fireAt-now());dueTimer?.unref?.();}
  return Promise.resolve();
 }
 // A due instant fired: its overdue tenants are dispatched from memory, with
 // the recovery admission, and no durable read (round-5 rulings (6)).
 async function fireDue(){
  if(closed)return;
  // At most DUE_BATCH tenants, earliest due first; due() arms the remainder.
  const at=now(),excluded=new Set([...active.keys(),...waiting(),...queued.keys(),...prepared.keys()]),popped=[],overdue=[];
  while(heap.length&&heap[0][0]<=at&&overdue.length<DUE_BATCH){const entry=pop();if(!live(entry))continue;popped.push(entry);if(!excluded.has(entry[1]))overdue.push(entry);}
  for(const entry of popped)push(entry);
  for(const [dueAt,tenant] of overdue){
   if(queued.has(tenant)||prepared.has(tenant))continue;
   if(!admits(tenant)){later(tenant);continue;}
   if(admitRecovered){try{if(!await admitRecovered(tenant)){later(tenant);continue;}}catch{later(tenant);continue;}}
   enqueue(tenant,'due',dueAt);
  }
  // The remainder's timer is armed now: a saturated pass below does not end.
  due().catch(()=>{});
  await drain({ wait: false }); // spaced: the recovery control patches the first unspaced call
  due().catch(()=>{});
 }
 async function drain({wait=true}={}){
  if(closed)return;if(clinical){await clinical;if(wait)await Promise.allSettled([...active.values()]);return;}
  // A tenant set aside by this pass (its scan or run failed) is not taken again
  // by it, whatever wakes it, until one retry interval has passed. The bound is
  // the interval, never the pass: a saturated pass does not end.
  const deferred=new Map(),setAside=tenant=>deferred.set(tenant,now()+retryMs);deferredNow=deferred;let dispatched=false;
  clinical=(async()=>{
   // Scans go one store page at a time. A long pass still refreshes the
   // earliest due instant (at most once per retry interval while work runs).
   while(!closed){
    const jump=prepared.size?ahead():null;
    if(!prepared.size||jump.length){
     const at=now(),candidates=byPriority(jump??[...queued].filter(([tenant])=>ready(tenant,at)));
     if(!candidates.length)break;
     const page=candidates.slice(0,PAGE);for(const [tenant]of page)queued.delete(tenant);
     const selected=page.filter(([tenant])=>{if(admits(tenant))return true;later(tenant);return false;});
     if(!selected.length)continue;
     counters.batches++;counters.selected+=selected.length;counters.maxBatch=Math.max(counters.maxBatch,selected.length);
     // Every dispatched task refreshes the due instant when it settles. With no
     // task running the first of those follows at once, so only a pass that is
     // already running work needs this (deferred) refresh.
     if(active.size)refreshDue();
     try{await scan(selected.map(([tenant])=>tenant));}
     catch{for(const [tenant,kind]of selected){enqueue(tenant,kind);later(tenant);setAside(tenant);}counters.retries++;break;}
     // Closed while the scan was out: nothing more is started.
     if(closed)break;
     for(const [tenant,kind]of selected)if(!queued.has(tenant))prepared.set(tenant,kind);
    }
    const room=concurrency-active.size;
    if(room<=0){await Promise.race(active.values());continue;}
    for(const [tenant,kind]of byPriority([...prepared]).slice(0,room)){
     const owed=since.get(tenant),startedAt=now(),kindClass=kind==='due'?'due':'clock';prepared.delete(tenant);since.delete(tenant);retryAt.delete(tenant);dispatched=true;
     // M1 by dispatch kind: queue wait (owed -> dispatch), cycle, owed -> settled.
     try{metrics.dispatched?.(kindClass,'wait',startedAt-(owed??startedAt));}catch{/* metrics only */}
     // A short dispatch pump fills free slots. Tenant ownership survives between
     // pumps; a held tenant does not block a newly addressed neighbor.
     // A failed run keeps the instant its work became owed (oldest-first).
     // A run that ends after close() began was interrupted by the role's own
     // shutdown: not a failure (no line, no count). Its work stays owed
     // durably (the pending mark, the due instant) for the next owner.
     const task=Promise.resolve().then(()=>run(tenant,kind)).then(()=>{const at=now();try{metrics.dispatched?.(kindClass,'cycle',at-startedAt);metrics.dispatched?.(kindClass,'total',at-(owed??startedAt));}catch{/* metrics only */}recovered(tenant);},error=>{if(closed)return;enqueue(tenant,kind,owed);fail(tenant,error);setAside(tenant);counters.retries++;}).finally(()=>{
      active.delete(tenant);
      if(!closed)armClinical();
      refreshDue();
     });active.set(tenant,task);
    }
   }
   // A pass that dispatched work leaves the lookup to its settling tasks.
   if(!dispatched)await due();
  })().finally(()=>{clinical=null;if(!closed)armClinical();});
  await clinical;
  // Explicit drains await entered work after releasing the dispatch pump.
  if(wait)await Promise.allSettled([...active.values()]);
 }
 let sweepTimer=null;const sweeps={runs:0,found:0,statements:0};
 async function sweep(){
  if(closed)return;let after=null;
  try{do{const rows=await store.pending(PAGE,{after});sweeps.statements++;
   for(const row of rows){if(!admits(row.tenant))continue;if(active.has(row.tenant)||queued.has(row.tenant)||prepared.has(row.tenant))continue;sweeps.found++;try{metrics.sweepFound?.();}catch{/* metrics only */}onPending(row.tenant,row.pendingAt);enqueue(row.tenant,'clock',row.pendingAt??undefined);}
   after=rows.length===PAGE?rows[rows.length-1].tenant:null;}while(after&&!closed);
   sweeps.runs++;
  }finally{if(!closed&&sweepMs!==undefined){sweepTimer=setTimer(bind(()=>{sweepTimer=null;sweep().catch(()=>{});}),sweepMs);sweepTimer?.unref?.();}}
  // The next sweep is armed before any dispatch is awaited: a saturated pass
  // does not end. A running pass takes the rows queued above itself (and arms
  // a new pass when it ends), so only an idle scheduler starts one here.
  if(!clinical)await drain({ wait: false }); // spaced: the recovery control patches the first unspaced call
 }
 let retryRecovery = false;
 function scheduleRecovery(delay) {
  if (closed || recoveryTimer) return;
  recoveryTimer = setTimer(bind(() => { recoveryTimer = null; recover().catch(() => {}); }), delay);
  recoveryTimer?.unref?.();
 }
 async function recover() {
  if (closed) return;
  try {
   // The cursor already moves past this sweep's refusals; a tenant still
   // set aside is skipped here, not excluded in SQL.
   // A row read while its tenant's cycle is in flight is skipped, as the sweep
   // skips it: that cycle's completion clears what it covers and wakes the
   // tenant for anything it does not (pendingAt), and a failed cycle re-queues
   // itself. Queuing it here ran a second, redundant cycle (review S1).
   const flying = new Set(active.keys());
   if (!loaded) { await load(); due().catch(() => {}); }
   const rows = await store.work(PAGE, {after: recoveryCursor});
   for (const row of rows) {
    if ((retryAt.get(row.tenant) ?? 0) > now() && !queued.has(row.tenant)) continue;
    if (!admits(row.tenant)) { later(row.tenant); continue; }
    if (admitRecovered) {
     try {
      if (!await admitRecovered(row.tenant)) { later(row.tenant); continue; }
     } catch { retryRecovery = true; continue; }
    }
    if (flying.has(row.tenant) || active.has(row.tenant)) continue;
    if (row.pendingAt !== null) onPending(row.tenant, row.pendingAt);
    enqueue(row.tenant, row.pendingAt !== null ? 'clock' : 'due', row.pendingAt !== null ? Math.min(row.pendingAt, row.nextDueAt ?? row.pendingAt) : (row.nextDueAt ?? undefined));
   }
   recoveryCursor = rows.length === PAGE ? rows[rows.length - 1].tenant : null;
   await drain({wait:false});
   if (recoveryCursor) scheduleRecovery(0);
   else if (retryRecovery) { retryRecovery = false; scheduleRecovery(retryMs); }
  } catch (error) {
   scheduleRecovery(retryMs);
   throw error;
  }
 }
 return Object.freeze({sweep,sweepStats:()=>({...sweeps}),removeTenant:tenant=>{failing.delete(tenant);queued.delete(tenant);prepared.delete(tenant);since.delete(tenant);later(tenant);setDue(tenant,null);unknown.delete(tenant);due().catch(()=>{});},wake,recover,drain,dueChanged,dueUnknown,
  // The earliest due instant in memory with the scheduler's exclusion (the B2 oracle's view).
  earliestDue:()=>earliest(new Set([...active.keys(),...waiting()])),
  stats:()=>({...counters,failing:failing.size,dues:dues.size,idle:!clinical&&!active.size&&!prepared.size&&![...queued.keys()].some(tenant=>(retryAt.get(tenant)??0)<=now())}),async close(){closed=true;watching?.();for(const value of [clinicalTimer,dueTimer,recoveryTimer,sweepTimer,unknownTimer])if(value)clearTimer(value);await Promise.allSettled([clinical,loading,...active.values()]);}});
}
module.exports={start,retryDelay,failureBackoff,PAGE,FAIL_CAP_MS,DUE_AGING_MS,DUE_BATCH,DUE_BATCH_GAP_MS,RETRY_MAX_MS};
