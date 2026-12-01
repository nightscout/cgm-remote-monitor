'use strict';
const assert=require('node:assert/strict');
const {create}=require('../lib/pgstream/checkpoint');
const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222',identity='a'.repeat(64);
const copy=value=>JSON.parse(JSON.stringify(value));
// Source protocol: the actual checkpoint/owner composition with a transactional
// SQL port. Native SQL row locking/JSONB behavior belongs to integration tests.
function fixture(maxBytes=1024*1024,creator=create,{onCommit}={}){
 let row,fallbacks=0,patches=[],fail=false;
 const connection={async holdAdvisoryLock(){return {available:true,close:async()=>{},async withTenant(tenant,fn){assert.equal(tenant,A);const before=copy(row);try{const value=await fn();if(fail)throw Error('COMMIT_LOST');return value;}catch(error){row=before;throw error;}}};},
  async query(text,values){
   assert.equal(values[0],A);
   if(text.startsWith('SELECT')){
    assert.equal(values.length,4);
    assert.match(text,/CASE WHEN output_digest=\$3 AND output_restore_generation IS NOT DISTINCT FROM \$4::bigint THEN projection->0->'output' END AS previous_output/,'UNCHANGED_OUTPUT_ONLY_FOR_MATCHING_CONTENT');
    const metadata=copy(row),body=metadata.projection[0].output;delete metadata.projection;
    const matches=row.output_digest===values[2]&&row.output_restore_generation===values[3];
    // Unchanged content carries the stored body (computed results only) in the SELECT itself.
    const previous=matches?copy(body):null;if(previous)fallbacks++;
    return {rows:[{...metadata,previous_output:previous}]};
   }
   if(text.startsWith('UPDATE')){row.checkpoint=values[2];const patch={completed:values[3],due:values[4],pending:values[5]};if(values[11]&&values[12])patch.output=JSON.parse(values[12])[0].output;patches.push(patch);row.work_completed=values[3];row.work_due_at=values[4];row.work_pending_at=values[5];row.output_identity=values[7];row.output_digest=values[8];row.output_revision=String(values[9]);row.output_restore_generation=values[10];row.delivery_revision=String(BigInt(row.delivery_revision)+BigInt(values[11]));if(values[11]&&values[12])row.projection=JSON.parse(values[12]);return {rowCount:1};}
   throw Error('UNEXPECTED_SQL');
  }};
 const store=creator({typed:true,connection,namespace:'synthetic',consumer:'evaluator-test',maxBytes,timeIntervalMs:60,now:()=>50,...(onCommit?{onCommit}:{})});
 row={tenant:A,contract_digest:store.digest,work_version:2,work_observed:['1',null,null,null,null,null],work_completed:[null,null,null,null,null,null],work_observed_at:['1',null,null,null,null,null],work_pending_at:1,work_due_at:null,work_enabled:true,work_activity_enabled:true,work_lifecycle_enabled:true,delivery_revision:'0',delivery_ack_revision:'0',output_identity:null,output_digest:null,output_revision:'0',output_restore_generation:null,projection:[{kind:'evaluator-work-v2',output:null}]};
 const current=()=>({...require('../lib/pgstream/work-state').state(row),output:row.projection[0].output?{...copy(row.projection[0].output),identity:row.output_identity,contentDigest:row.output_digest,outputRevision:Number(row.output_revision),restoreGeneration:row.output_restore_generation}:null});
 // A caller's frame (a realtime-style component) is never stored nor hashed (contract C2(2)).
 const result=()=>({checkpoint:1,trigger:'acquisition',properties:{bgnow:123},emitted:[],requested:[],frame:{sgvs:[{mgdl:123}],lastUpdated:10},due:{dueAt:100,slow:[]}});
 return {store,result,state:()=>({...copy(current()),checkpoint:row.checkpoint}),patches,fallbacks:()=>fallbacks,observe(){row.work_observed[0]='2';row.work_pending_at=20;},fail(){fail=true;}};
}
describe('completed checkpoint output transfer contract',function(){
 it('refuses retired implicit/false checkpoint selection before opening a connection',()=>{for(const typed of [undefined,false])assert.throws(()=>create({typed,connection:new Proxy({},{get(){throw Error('retired selection touched connection');}})}),/EVALUATOR_CHECKPOINT_TYPED_REQUIRED/);});
 it('control: removing typed selection refusal admits a retired caller; the restored factory refuses it',()=>{
  const fs=require('node:fs'),vm=require('node:vm'),file=require.resolve('../lib/pgstream/checkpoint'),source=fs.readFileSync(file,'utf8');
  const needle="if (options.typed !== true) throw new TypeError('EVALUATOR_CHECKPOINT_TYPED_REQUIRED');";assert(source.includes(needle));
  const broken={exports:{}};vm.runInThisContext('(function(require,module,exports){'+source.replace(needle,'')+'\n})',{filename:file})(require('node:module').createRequire(file),broken,broken.exports);
  const options={connection:{},namespace:'synthetic',consumer:'evaluator-test',maxBytes:1024,timeIntervalMs:1000};
  const criterion=creator=>assert.throws(()=>creator(options),/EVALUATOR_CHECKPOINT_TYPED_REQUIRED/,'RETIRED_CALLER_MUST_REFUSE');
  assert.throws(()=>criterion(broken.exports.create),/RETIRED_CALLER_MUST_REFUSE/);criterion(create);
 });


 async function seed(f){await f.store.own(()=>{});return f.store.complete(A,{readTenant:A,observed:{clock:'1'},identity,result:f.result()});}
 it('control: removing the conditional payload guard carries a stale body, then restored SQL passes',async()=>{
  const fs=require('node:fs'),Module=require('node:module'),path=require('node:path'),file=require.resolve('../lib/pgstream/typed-checkpoint'),source=fs.readFileSync(file,'utf8');
  const needle='const matchingOutput="output_digest=$3 AND output_restore_generation IS NOT DISTINCT FROM $4::bigint";';assert.equal(source.split(needle).length,2);
  const altered=new Module(file,module);altered.filename=file;altered.paths=Module._nodeModulePaths(path.dirname(file));altered._compile(source.replace(needle,'const matchingOutput="true";'),file);
  await assert.rejects(seed(fixture(1024*1024,altered.exports.create)),/UNCHANGED_OUTPUT_ONLY_FOR_MATCHING_CONTENT/);await seed(fixture());
 });
 it('patches only metadata for unchanged TIME content while preserving current due and completed versions',async()=>{
  const f=fixture(),first=await seed(f);f.observe();const result=f.result();result.frame.lastUpdated=50;result.due.dueAt=200;
  const next=await f.store.complete(A,{readTenant:A,observed:{clock:'2'},identity,result});
  assert.equal(next.changed,false);assert.deepEqual(next.output,first.output);
  assert(!Object.hasOwn(f.patches[1],'output'),'UNCHANGED_OUTPUT_MUST_NOT_BE_SENT');assert(Buffer.byteLength(JSON.stringify(f.patches[1]))<1024);
  assert.equal(f.state().nextDueAt,200);assert.deepEqual(f.state().completed,{clock:'2'});assert.equal(f.state().pendingAt,null);assert.equal(f.state().output.outputRevision,1);
 });
 async function progressOnly(creator=create){
  const f=fixture(1024*1024,creator),first=await seed(f);f.observe();const result=f.result();result.checkpoint=2;
  const next=await f.store.complete(A,{readTenant:A,observed:{clock:'2'},identity,result});
  assert.equal(next.changed,false,'PROGRESS_ONLY_MUST_NOT_CHANGE_OUTPUT');assert.equal(next.output.outputRevision,1,'PROGRESS_ONLY_OUTPUT_REVISION');
  assert.deepEqual(next.output,first.output,'PROGRESS_ONLY_CARRIES_STORED_OUTPUT');assert.equal(next.output.inputCheckpoint,1,'OUTPUT_RETAINS_CAPTURED_COVERAGE');
  assert.equal(f.state().checkpoint,2,'COMPLETED_COVERAGE_ADVANCES');assert.deepEqual(f.state().completed,{clock:'2'});assert(!Object.hasOwn(f.patches[1],'output'),'PROGRESS_ONLY_MUST_NOT_REWRITE_PAYLOAD');
 }
 it('advances clinical completion coverage without rewriting identical captured output',()=>progressOnly());
 it('control: hashing completion checkpoint as content makes progress-only output rewrite; restored digest passes',async()=>{
  const fs=require('node:fs'),Module=require('node:module'),path=require('node:path'),file=require.resolve('../lib/pgstream/typed-checkpoint'),source=fs.readFileSync(file,'utf8');
  const needle='hash({identity,properties:';assert.equal(source.split(needle).length,2);
  const altered=new Module(file,module);altered.filename=file;altered.paths=Module._nodeModulePaths(path.dirname(file));altered._compile(source.replace(needle,'hash({identity,checkpoint:result.checkpoint,properties:'),file);
  await assert.rejects(progressOnly(altered.exports.create),/PROGRESS_ONLY_MUST_NOT_CHANGE_OUTPUT/);await progressOnly();
 });
 it('publishes changed content and restore epoch together with completion',async()=>{const f=fixture();await seed(f);const result=f.result();result.properties.bgnow=124;
  const next=await f.store.complete(A,{readTenant:A,observed:{clock:'1'},identity,result,restoreGeneration:7});assert(next.changed);assert.equal(next.output.outputRevision,2);assert.equal(f.state().output.restoreGeneration,'7');assert.deepEqual(f.state().completed,{clock:'1'});assert(Object.hasOwn(f.patches[1],'output'));});
 it('refuses rollback, byte overflow and failed COMMIT without advancing persisted output',async()=>{const f=fixture(),first=await seed(f),before=f.state(),held=JSON.stringify(first.output);
  await assert.rejects(f.store.complete(A,{readTenant:A,observed:{clock:'0'},identity,result:f.result()}),/VERSION_REFUSED/);
  const huge=f.result();huge.properties.synthetic='x'.repeat(1024*1024);await assert.rejects(f.store.complete(A,{readTenant:A,observed:{clock:'1'},identity,result:huge}),/BYTE_BOUND/);
  f.fail();await assert.rejects(f.store.complete(A,{readTenant:A,observed:{clock:'1'},identity,result:f.result()}),/COMMIT_LOST/);assert.deepEqual(f.state(),before);
  assert.equal(JSON.stringify(first.output),held);
 });
});

// Contract C2(2) (gate MT-R4-EV-FRAME): the checkpoint holds the work ledger,
// the delivery anchors and the computed results; no browser frame and no
// window rows, and the content digest covers the computed results only.
describe('completed checkpoint holds no frame and no window rows (C2(2))',function(){
 const digest=value=>require('node:crypto').createHash('sha256').update(require('../lib/server/serve/evaluator-runtime').canonical(value)).digest('hex');
 const computed=result=>({identity,properties:result.properties,emitted:result.emitted,requested:result.requested});
 it('stores the computed results without the frame or window rows; the digest covers the computed results only',async()=>{
  const f=fixture();await f.store.own(()=>{});const result={...f.result(),rows:[{synthetic:'window-row'}],encodedRows:[{synthetic:'window-row'}]};
  const first=await f.store.complete(A,{readTenant:A,observed:{clock:'1'},identity,result}),saved=f.state().output;
  for(const key of ['frame','rows'])assert.equal(Object.hasOwn(saved,key),false,'STORED_OUTPUT_HOLDS_NO_'+key.toUpperCase());
  assert.equal(JSON.stringify(f.patches[0].output).includes('sgvs'),false,'NO_FRAME_TEXT_STORED');
  assert.deepEqual(saved.result.properties,result.properties);assert.deepEqual(saved.result.emitted,result.emitted);assert.deepEqual(saved.result.requested,result.requested);
  assert.equal(saved.contentDigest,digest(computed(result)),'DIGEST_OF_COMPUTED_RESULTS');assert.equal(first.output.contentDigest,saved.contentDigest);
  const again=fixture();await again.store.own(()=>{});await again.store.complete(A,{readTenant:A,observed:{clock:'1'},identity,result:{...again.result(),frame:{sgvs:[{mgdl:1}],lastUpdated:99}}});
  assert.equal(again.state().output.contentDigest,saved.contentDigest,'DIGEST_STABLE_AND_FRAME_FREE');
 });
 // The gate: every computed-result change moves the output revision; a
 // frame-only change keeps it and still wakes realtime through the completed clock.
 async function revisions(creator=create){
  const f=fixture(1024*1024,creator);await f.store.own(()=>{});
  await f.store.complete(A,{readTenant:A,observed:{clock:'1'},identity,result:f.result()});
  // Each step changes one computed result against the stored one.
  const steps={properties:r=>{r.properties={bgnow:124};},emitted:r=>{r.properties={bgnow:124};r.emitted=[{level:1}];},
   requested:r=>{r.properties={bgnow:124};r.emitted=[{level:1}];r.requested=[{notify:'synthetic'}];}};
  let revision=1;
  for(const [name,mutate] of Object.entries(steps)){
   const result=f.result();mutate(result);const next=await f.store.complete(A,{readTenant:A,observed:{clock:'1'},identity,result});
   assert.equal(next.changed,true,'COMPUTED_RESULT_CHANGE_MUST_MOVE_REVISION:'+name);assert.equal(next.output.outputRevision,++revision);
  }
 }
 it('moves the output revision for every computed-result change',()=>revisions());
 it('control: a digest that compares a changed computed result as equal keeps the revision; restored passes',async()=>{
  const fs=require('node:fs'),Module=require('node:module'),path=require('node:path'),file=require.resolve('../lib/pgstream/typed-checkpoint'),source=fs.readFileSync(file,'utf8');
  const needle='hash({identity,properties:result.properties,';assert.equal(source.split(needle).length,2);
  const altered=new Module(file,module);altered.filename=file;altered.paths=Module._nodeModulePaths(path.dirname(file));altered._compile(source.replace(needle,'hash({identity,'),file);
  await assert.rejects(revisions(altered.exports.create),/COMPUTED_RESULT_CHANGE_MUST_MOVE_REVISION:properties/);await revisions();
 });
 it('keeps the revision for a frame-only change and wakes realtime once the completed clock moves',async()=>{
  const wakes=[],f=fixture(1024*1024,create,{onCommit:hint=>wakes.push(hint)});await f.store.own(()=>{});
  await f.store.complete(A,{readTenant:A,observed:{clock:'1'},identity,result:f.result()});assert.deepEqual(wakes.map(w=>w.kind),['complete']);
  const same=f.result();same.frame={sgvs:[{mgdl:999}],lastUpdated:60};
  const repeat=await f.store.complete(A,{readTenant:A,observed:{clock:'1'},identity,result:same});
  assert.equal(repeat.changed,false);assert.equal(wakes.length,1,'NO_WAKE_WITHOUT_A_COMPLETED_CLOCK_MOVE');
  f.observe();const moved=await f.store.complete(A,{readTenant:A,observed:{clock:'2'},identity,result:same});
  assert.equal(moved.changed,false);assert.equal(moved.output.outputRevision,1,'FRAME_ONLY_KEEPS_REVISION');
  assert.equal(wakes.length,2,'COMPLETED_CLOCK_MOVE_WAKES_REALTIME');assert.equal(wakes[1].notification,false,'A_FRAME_ONLY_WAKE_OWES_NO_NOTIFICATION');
 });
});
