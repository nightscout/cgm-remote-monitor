'use strict';
const assert=require('node:assert/strict');
const {create}=require('../lib/pgstream/checkpoint');
const {KEPT_FRAME}=require('../lib/pgstream/typed-checkpoint');
const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222',identity='a'.repeat(64);
const copy=value=>JSON.parse(JSON.stringify(value));
// Source protocol: the actual checkpoint/owner composition with a transactional
// SQL port. Native SQL row locking/JSONB behavior belongs to integration tests.
function fixture(maxBytes=1024*1024,creator=create){
 let row,fallbacks=0,patches=[],fail=false;
 const connection={async holdAdvisoryLock(){return {available:true,close:async()=>{},async withTenant(tenant,fn){assert.equal(tenant,A);const before=copy(row);try{const value=await fn();if(fail)throw Error('COMMIT_LOST');return value;}catch(error){row=before;throw error;}}};},
  async query(text,values){
   assert.equal(values[0],A);
   if(text.startsWith("SELECT projection->0->'output'")){fallbacks++;return {rows:[{output:copy(row.projection[0].output)}]};}
   if(text.startsWith('SELECT')){
    assert.equal(values.length,5);assert.equal(typeof values[4],'boolean');
    assert.match(text,/CASE WHEN output_digest=\$3 AND output_restore_generation IS NOT DISTINCT FROM \$4::bigint AND \$5::boolean THEN \(projection->0->'output'\)-'rows'-'frame' END AS output_summary/,'COLD_NULL_OUTPUT_MUST_NOT_DELETE_JSONB_SCALAR');
    assert.match(text,/CASE WHEN output_digest=\$3 AND output_restore_generation IS NOT DISTINCT FROM \$4::bigint AND NOT \$5::boolean THEN projection->0->'output' END AS previous_output/);
    const metadata=copy(row),body=metadata.projection[0].output;delete metadata.projection;
    const matches=row.output_digest===values[2]&&row.output_restore_generation===values[3];
    const summary=matches&&values[4]?copy(body):null;if(summary){delete summary.rows;delete summary.frame;}
    // A missing hint transfers the physical body in the locked SELECT itself;
    // invalid supplied hints use the explicit fallback query above.
    const previous=matches&&!values[4]?copy(body):null;if(previous)fallbacks++;
    return {rows:[{...metadata,output_summary:summary,frame_at:matches&&values[4]?body?.frame?.lastUpdated??null:null,previous_output:previous}]};
   }
   if(text.startsWith('UPDATE')){row.checkpoint=values[2];const patch={completed:values[3],due:values[4],pending:values[5]};if(values[11]&&values[12])patch.output=JSON.parse(values[12])[0].output;patches.push(patch);row.work_completed=values[3];row.work_due_at=values[4];row.work_pending_at=values[5];row.output_identity=values[7];row.output_digest=values[8];row.output_revision=String(values[9]);row.output_restore_generation=values[10];row.delivery_revision=String(BigInt(row.delivery_revision)+BigInt(values[11]));if(values[11]&&values[12])row.projection=JSON.parse(values[12]);return {rowCount:1};}
   throw Error('UNEXPECTED_SQL');
  }};
 const store=creator({typed:true,connection,namespace:'synthetic',consumer:'evaluator-test',maxBytes,timeIntervalMs:60,now:()=>50});
 row={tenant:A,contract_digest:store.digest,work_version:2,work_observed:['1',null,null,null,null,null],work_completed:[null,null,null,null,null,null],work_observed_at:['1',null,null,null,null,null],work_pending_at:1,work_due_at:null,work_enabled:true,work_activity_enabled:true,work_lifecycle_enabled:true,delivery_revision:'0',delivery_ack_revision:'0',output_identity:null,output_digest:null,output_revision:'0',output_restore_generation:null,projection:[{kind:'evaluator-work-v2',output:null}]};
 const current=()=>({...require('../lib/pgstream/work-state').state(row),output:row.projection[0].output?{...copy(row.projection[0].output),identity:row.output_identity,contentDigest:row.output_digest,outputRevision:Number(row.output_revision),restoreGeneration:row.output_restore_generation}:null});
 const result=()=>({checkpoint:1,trigger:'acquisition',properties:{bgnow:123},emitted:[],requested:[],encodedRows:[{synthetic:'x'.repeat(32768)}],frame:{sgvs:[{mgdl:123}],lastUpdated:10},due:{dueAt:100,slow:[]}});
 return {store,result,state:()=>({...copy(current()),checkpoint:row.checkpoint}),patches,fallbacks:()=>fallbacks,observe(){row.work_observed[0]='2';row.work_pending_at=20;},fail(){fail=true;}};
}
describe('completed checkpoint retained-output transfer contract',function(){
 it('refuses retired implicit/false checkpoint selection before opening a connection',()=>{for(const typed of [undefined,false])assert.throws(()=>create({typed,connection:new Proxy({},{get(){throw Error('retired selection touched connection');}})}),/EVALUATOR_CHECKPOINT_TYPED_REQUIRED/);});
 it('control: removing typed selection refusal admits a retired caller; the restored factory refuses it',()=>{
  const fs=require('node:fs'),vm=require('node:vm'),file=require.resolve('../lib/pgstream/checkpoint'),source=fs.readFileSync(file,'utf8');
  const needle="if (options.typed !== true) throw new TypeError('EVALUATOR_CHECKPOINT_TYPED_REQUIRED');";assert(source.includes(needle));
  const broken={exports:{}};vm.runInThisContext('(function(require,module,exports){'+source.replace(needle,'')+'\n})',{filename:file})(require('node:module').createRequire(file),broken,broken.exports);
  const options={connection:{},namespace:'synthetic',consumer:'evaluator-test',maxBytes:1024,timeIntervalMs:1000};
  const criterion=creator=>assert.throws(()=>creator(options),/EVALUATOR_CHECKPOINT_TYPED_REQUIRED/,'RETIRED_CALLER_MUST_REFUSE');
  assert.throws(()=>criterion(broken.exports.create),/RETIRED_CALLER_MUST_REFUSE/);criterion(create);
 });

 async function seed(f){await f.store.own(()=>{});return f.store.complete(A,{observed:{clock:'1'},identity,result:f.result()});}
 it('control: removing the conditional payload guard fails cold-output safety, then restored SQL passes',async()=>{
  const fs=require('node:fs'),Module=require('node:module'),path=require('node:path'),file=require.resolve('../lib/pgstream/typed-checkpoint'),source=fs.readFileSync(file,'utf8');
  const needle='const matchingOutput="output_digest=$3 AND output_restore_generation IS NOT DISTINCT FROM $4::bigint";';assert.equal(source.split(needle).length,2);
  const altered=new Module(file,module);altered.filename=file;altered.paths=Module._nodeModulePaths(path.dirname(file));altered._compile(source.replace(needle,'const matchingOutput="true";'),file);
  await assert.rejects(seed(fixture(1024*1024,altered.exports.create)),/COLD_NULL_OUTPUT_MUST_NOT_DELETE_JSONB_SCALAR/);await seed(fixture());
 });
 it('patches only metadata for unchanged TIME content while preserving current due and completed versions',async()=>{
  const f=fixture(),first=await seed(f);f.observe();const result=f.result();result.frame.lastUpdated=50;result.due.dueAt=200;
  const hint={...first.output,runtimeId:'same-runtime'},next=await f.store.complete(A,{observed:{clock:'2'},identity,result,retainedOutput:hint});
  assert.equal(f.fallbacks(),0,'MATCHED_RETAINED_OUTPUT_MUST_AVOID_FULL_TRANSFER');assert.equal(next.changed,false);assert.equal(next.output,hint);
  assert(!Object.hasOwn(f.patches[1],'output'),'UNCHANGED_OUTPUT_MUST_NOT_BE_SENT');assert(Buffer.byteLength(JSON.stringify(f.patches[1]))<1024);
  assert.equal(f.state().nextDueAt,200);assert.deepEqual(f.state().completed,{clock:'2'});assert.equal(f.state().pendingAt,null);assert.equal(f.state().output.outputRevision,1);
 });
 async function progressOnly(creator=create){
  const f=fixture(1024*1024,creator),first=await seed(f);f.observe();const result=f.result();result.checkpoint=2;
  const next=await f.store.complete(A,{observed:{clock:'2'},identity,result,retainedOutput:first.output});
  assert.equal(next.changed,false,'PROGRESS_ONLY_MUST_NOT_CHANGE_OUTPUT');assert.equal(next.output.outputRevision,1,'PROGRESS_ONLY_OUTPUT_REVISION');
  assert.equal(next.output,first.output,'PROGRESS_ONLY_RETAINS_CAPTURED_OUTPUT');assert.equal(next.output.inputCheckpoint,1,'OUTPUT_RETAINS_CAPTURED_COVERAGE');
  assert.equal(f.state().checkpoint,2,'COMPLETED_COVERAGE_ADVANCES');assert.deepEqual(f.state().completed,{clock:'2'});assert(!Object.hasOwn(f.patches[1],'output'),'PROGRESS_ONLY_MUST_NOT_REWRITE_PAYLOAD');assert.equal(f.fallbacks(),0);
 }
 it('advances clinical completion coverage without rewriting identical captured output',()=>progressOnly());
 it('control: hashing completion checkpoint as content makes progress-only output rewrite; restored digest passes',async()=>{
  const fs=require('node:fs'),Module=require('node:module'),path=require('node:path'),file=require.resolve('../lib/pgstream/typed-checkpoint'),source=fs.readFileSync(file,'utf8');
  const first='identity:output.identity,properties:',second='hash({identity,properties:';assert(source.includes(first)&&source.includes(second));
  const altered=new Module(file,module);altered.filename=file;altered.paths=Module._nodeModulePaths(path.dirname(file));altered._compile(source.replace(first,'identity:output.identity,checkpoint:output.result.checkpoint,properties:').replace(second,'hash({identity,checkpoint:result.checkpoint,properties:'),file);
  await assert.rejects(progressOnly(altered.exports.create),/PROGRESS_ONLY_MUST_NOT_CHANGE_OUTPUT/);await progressOnly();
 });
 for(const [name,mutate] of Object.entries({missing:()=>undefined,tenant:o=>({...o,tenant:B}),identity:o=>({...o,identity:'b'.repeat(64)}),restore:o=>({...o,restoreGeneration:99}),revision:o=>({...o,outputRevision:99}),digest:o=>({...o,contentDigest:'bad'}),frame:o=>({...o,frame:{...o.frame,sgvs:[]}}),rows:o=>({...o,rows:[]}),result:o=>({...o,result:{...o.result,properties:{bad:true}}}),time:o=>({...o,frame:{...o.frame,lastUpdated:99}})}))it('recovers physical output for '+name+' retained hint',async()=>{
  const f=fixture(),first=await seed(f),retainedOutput=mutate(copy(first.output));const next=await f.store.complete(A,{observed:{clock:'1'},identity,result:f.result(),retainedOutput});
  assert.equal(f.fallbacks(),1,'INVALID_RETAINED_OUTPUT_MUST_READ_PHYSICAL');assert.deepEqual(next.output,first.output);assert.equal(next.changed,false);
 });
 it('publishes changed content and restore epoch together with completion',async()=>{const f=fixture(),first=await seed(f),result=f.result();result.properties.bgnow=124;
  const next=await f.store.complete(A,{observed:{clock:'1'},identity,result,restoreGeneration:7,retainedOutput:first.output});assert(next.changed);assert.equal(next.output.outputRevision,2);assert.equal(f.state().output.restoreGeneration,'7');assert.deepEqual(f.state().completed,{clock:'1'});assert(Object.hasOwn(f.patches[1],'output'));});
 it('refuses rollback, byte overflow and failed COMMIT without advancing retained or persisted output',async()=>{const f=fixture(),first=await seed(f),before=f.state(),held=JSON.stringify(first.output),kept=first.output[KEPT_FRAME];
  await assert.rejects(f.store.complete(A,{observed:{clock:'0'},identity,result:f.result(),retainedOutput:first.output}),/VERSION_REFUSED/);
  const huge=f.result();huge.frame.sgvs=[{synthetic:'x'.repeat(1024*1024)}];await assert.rejects(f.store.complete(A,{observed:{clock:'1'},identity,result:huge,retainedOutput:first.output}),/BYTE_BOUND/);
  f.fail();await assert.rejects(f.store.complete(A,{observed:{clock:'1'},identity,result:f.result(),retainedOutput:first.output}),/COMMIT_LOST/);assert.deepEqual(f.state(),before);
  // The retained output is the stored output without its frame (decision evaluator-memory-round4, C1).
  const {frame,...stored}=before.output;assert.deepEqual(JSON.parse(held),stored);assert.equal(JSON.stringify(first.output),held);
  assert.deepEqual(first.output[KEPT_FRAME],kept);assert.deepEqual(kept,{content:before.output.contentDigest,lastUpdated:frame.lastUpdated,rows:before.output.rows});
 });
});

// Decision evaluator-memory-round4, C1: after the durable commit the retained
// output keeps the browser frame only as the content digest taken with it and
// its lastUpdated. The stored output, its digest and its frame are unchanged.
describe('completed checkpoint retained output without its frame (C1)',function(){
 const compile=(replace)=>{
  const fs=require('node:fs'),Module=require('node:module'),path=require('node:path'),file=require.resolve('../lib/pgstream/typed-checkpoint');let source=fs.readFileSync(file,'utf8');
  for(const [from,to] of replace){assert.equal(source.split(from).length,2,'CONTROL_NEEDLE_MUST_BE_UNIQUE');source=source.replace(from,to);}
  const altered=new Module(file,module);altered.filename=file;altered.paths=Module._nodeModulePaths(path.dirname(file));altered._compile(source,file);return altered.exports.create;
 };
 const digest=value=>require('node:crypto').createHash('sha256').update(require('../lib/server/serve/evaluator-runtime').canonical(value)).digest('hex');
 async function stored(creator=create){
  const f=fixture(1024*1024,creator);await f.store.own(()=>{});const result=f.result();
  const first=await f.store.complete(A,{observed:{clock:'1'},identity,result});
  return {f,result,first};
 }
 it('stores the same output, digest and frame, and retains no frame',async()=>{
  const {f,result,first}=await stored(),saved=f.state().output;
  assert.deepEqual(saved.frame,result.frame,'STORED_FRAME_IDENTICAL');
  assert.equal(saved.contentDigest,digest({identity,properties:result.properties,emitted:result.emitted,requested:result.requested,rows:result.encodedRows,frame:{...result.frame,lastUpdated:0}}),'DIGEST_IDENTICAL');
  assert.equal(Object.hasOwn(first.output,'frame'),false,'RETAINED_OUTPUT_KEEPS_NO_FRAME');
  assert.deepEqual(first.output[KEPT_FRAME],{content:saved.contentDigest,lastUpdated:result.frame.lastUpdated,rows:result.encodedRows});
  const {frame,...rest}=saved;delete rest.identity;delete rest.contentDigest;delete rest.outputRevision;delete rest.restoreGeneration;
  assert.deepEqual(f.patches[0].output,{...rest,frame},'STORED_BODY_IDENTICAL');
 });
 async function sameContent(creator=create,tamper=value=>value){
  const {f,first}=await stored(creator);f.observe();const result=f.result();result.frame.lastUpdated=50;
  const hint=tamper({...first.output,runtimeId:'same-runtime'}),next=await f.store.complete(A,{observed:{clock:'2'},identity,result,retainedOutput:hint});
  return {f,first,hint,next};
 }
 it('reuses the frameless retained output for unchanged content without a physical read',async()=>{
  const {f,hint,next}=await sameContent();
  assert.equal(f.fallbacks(),0,'KEPT_HASH_MUST_AVOID_PHYSICAL_READ');assert.equal(next.changed,false);assert.equal(next.output,hint);
  assert(!Object.hasOwn(f.patches[1],'output'));
 });
 for(const [name,tamper] of Object.entries({hash:o=>({...o,[KEPT_FRAME]:{...o[KEPT_FRAME],content:'0'.repeat(64)}}),time:o=>({...o,[KEPT_FRAME]:{...o[KEPT_FRAME],lastUpdated:99}}),missing:o=>{const v={...o};delete v[KEPT_FRAME];return v;},rows:o=>({...o,rows:[...o.rows]})}))
 it('falls back to the physical output for a wrong kept '+name,async()=>{
  const {f,first,next}=await sameContent(create,tamper);
  assert.equal(f.fallbacks(),1,'WRONG_KEPT_HASH_MUST_READ_PHYSICAL');assert.equal(next.changed,false);
  assert.deepEqual(JSON.parse(JSON.stringify(next.output)),JSON.parse(JSON.stringify(first.output)));assert.deepEqual(next.output[KEPT_FRAME],first.output[KEPT_FRAME]);
  assert(!Object.hasOwn(f.patches[1],'output'),'PHYSICAL_FALLBACK_REWRITES_NOTHING');
 });
 it('control: a retained check that ignores the kept hash takes a wrong hash as current; restored passes',async()=>{
  const broken=compile([['&&keptContent(value)===row.output_digest;}catch{return false;}};\n const compact','&&true;}catch{return false;}};\n const compact']]);
  const {f}=await sameContent(broken,o=>({...o,[KEPT_FRAME]:{...o[KEPT_FRAME],content:'0'.repeat(64)}}));
  assert.equal(f.fallbacks(),0,'CONTROL_MUST_GO_RED');
  const {f:restored}=await sameContent(create,o=>({...o,[KEPT_FRAME]:{...o[KEPT_FRAME],content:'0'.repeat(64)}}));assert.equal(restored.fallbacks(),1);
 });
 async function changedFrame(creator=create){
  const {f,first}=await stored(creator);f.observe();const result=f.result();result.frame.sgvs=[{mgdl:124}];result.frame.lastUpdated=50;
  const next=await f.store.complete(A,{observed:{clock:'2'},identity,result,retainedOutput:{...first.output,runtimeId:'same-runtime'}});
  assert.equal(next.changed,true,'CHANGED_FRAME_MUST_NOT_BE_TAKEN_AS_UNCHANGED');assert.equal(next.output.outputRevision,2);
  assert.deepEqual(f.patches[1].output.frame,result.frame);assert.deepEqual(f.state().output.frame,result.frame);
  assert.equal(Object.hasOwn(next.output,'frame'),false);assert.deepEqual(next.output[KEPT_FRAME],{content:f.state().output.contentDigest,lastUpdated:50,rows:result.encodedRows});
 }
 it('never takes a changed frame as unchanged against a frameless retained output',()=>changedFrame());
 it('control: a completion digest without the frame takes a changed frame as unchanged; restored passes',async()=>{
  const broken=compile([['rows:result.encodedRows??result.rows,frame:{...result.frame,lastUpdated:0}});','rows:result.encodedRows??result.rows});'],['rows:output.rows,frame:{...output.frame,lastUpdated:0}});','rows:output.rows});']]);
  await assert.rejects(changedFrame(broken),/CHANGED_FRAME_MUST_NOT_BE_TAKEN_AS_UNCHANGED/);await changedFrame();
 });
});
