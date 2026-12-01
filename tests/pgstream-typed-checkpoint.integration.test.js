'use strict';
const assert=require('node:assert/strict');
const {optInSuite}=require('./support/opt-in');
const {create,WORK_COLUMNS}=require('../lib/pgstream/checkpoint');
const {run}=require('../lib/migrations/postgres');
const scope=require('../lib/storage/tenant-scope');
optInSuite(process.env.NS_PGSTREAM_ROLE_TEST==='1'&&!!process.env.NS_TEST_POSTGRES_ADMIN_URI,'NS_PGSTREAM_ROLE_TEST=1 with disposable NS_TEST_POSTGRES_ADMIN_URI')('typed evaluator receipts and output handoff on actual PostgreSQL',function(){
 this.timeout(30000);const lab=require('./fixtures/tenant-projection-evaluator')();let store,table;
 before(async()=>{await lab.open();table='"'+lab.replayNamespace+'".tenant_consumer_checkpoint';await run('up',{direct:true,connectionString:process.env.NS_TEST_POSTGRES_ADMIN_URI,namespace:lab.replayNamespace,catalogue:require('../migrations/candidates/postgres-evaluator-work-v2.json')});await lab.admin.query('GRANT UPDATE('+WORK_COLUMNS.join(',')+') ON '+table+' TO "'+lab.readerRole+'"');await lab.admin.query('CREATE POLICY typed_receipts ON '+table+' TO "'+lab.readerRole+'" USING (consumer=\'evaluator-typed-completed\') WITH CHECK (consumer=\'evaluator-typed-completed\')');});
 beforeEach(async()=>{await lab.reset();store=create({connection:lab.reader,namespace:lab.replayNamespace,consumer:'evaluator-typed',maxBytes:4194304,timeIntervalMs:60000,typed:true});for(const tenant of [lab.A,lab.B])await lab.provision(store.consumer,tenant,null,0,store.digest);await store.own(()=>{});await store.admit([lab.A,lab.B]);});
 afterEach(async()=>{await store?.close();});after(()=>lab.close());
 const result=()=>({checkpoint:1,trigger:'acquisition',properties:{bgnow:123},emitted:[],requested:[],encodedRows:[{synthetic:'x'.repeat(32768)}],frame:{sgvs:[{mgdl:123}],lastUpdated:10},due:{dueAt:8572.42857142857,slow:[]}});
 const row=async tenant=>(await lab.admin.query('SELECT * FROM '+table+' WHERE consumer=$1 AND tenant_id=$2',[store.consumer,tenant])).rows[0];
 it('commits exact source versions and control outbox while tenant work is suspended',async()=>{await store.observe(lab.A,'clock','9007199254740993');await store.observe(lab.B,'activity','1',false);assert.deepEqual(await store.begin(lab.A),{clock:'9007199254740993'});assert.equal((await row(lab.B)).work_enabled,false);assert.equal((await row(lab.B)).delivery_revision,'1','CONTROL_COMMITS_DELIVERY_OBLIGATION');assert.equal((await row(lab.A)).delivery_revision,'0');assert.deepEqual((await store.work()).map(r=>r.tenant),[lab.A]);});
 it('atomically separates typed progress from immutable output and advances durable handoff once',async()=>{await store.observe(lab.A,'clock','1');const first=await scope.withTenant(lab.A,()=>store.complete(lab.A,{readTenant:lab.A,observed:{clock:'1'},identity:'a'.repeat(64),restoreGeneration:'9007199254740993',result:result()}));const stored=await row(lab.A);assert.equal(stored.work_due_at,'8573');assert.equal(stored.output_restore_generation,'9007199254740993');assert.deepEqual(Object.keys(stored.projection[0]).sort(),['kind','output']);assert(!Object.hasOwn(stored.projection[0].output,'outputRevision'));assert.equal(stored.delivery_revision,'1');assert.equal(first.deliveryPending,true);await store.observe(lab.A,'clock','2');const next=await scope.withTenant(lab.A,()=>store.complete(lab.A,{readTenant:lab.A,observed:{clock:'2'},identity:'a'.repeat(64),restoreGeneration:'9007199254740993',result:result()}));assert.equal(next.changed,false);assert.deepEqual(next.output,first.output);const saved=await row(lab.A);assert.deepEqual(saved.projection,stored.projection);assert.equal(saved.delivery_revision,'1');assert.equal(next.deliveryPending,false,'UNCHANGED_OUTPUT_IS_NO_NEW_OBLIGATION');assert.equal(saved.delivery_ack_revision,'0','EVALUATOR_WRITES_NO_DELIVERY_ACK');});
 // M1 (lib/metrics): a completion reports the writer's durable mark of the
 // oldest owed input only when it covers that input.
 it('reports coveredAt only when the completion covers the oldest owed input',async()=>{await store.observe(lab.A,'clock','1');const pending=Number((await row(lab.A)).work_pending_at);assert(Number.isSafeInteger(pending)&&pending>0);const first=await scope.withTenant(lab.A,()=>store.complete(lab.A,{readTenant:lab.A,observed:{clock:'1'},identity:'a'.repeat(64),result:result()}));assert.equal(first.coveredAt,pending,'COVERED_MARK');assert.equal(first.pendingAt,null);await store.observe(lab.A,'clock','2');const second=await scope.withTenant(lab.A,()=>store.complete(lab.A,{readTenant:lab.A,observed:{clock:'1'},identity:'a'.repeat(64),result:result()}));assert.equal(second.coveredAt,null,'UNCOVERED_INPUT_REPORTED_COVERED');assert.equal(second.pendingAt,Number((await row(lab.A)).work_pending_at));});
 // All-input M1 (lane mt-plannable-scale-20261121, R2). The carried mark must
 // stay at or before every input still owed. Counterexample on the old carry
 // (each source's latest mark): U at 3000 and V at 5000 both arrive after
 // begin() read; the completion covers neither and carried 5000, past U.
 const writerMark=at=>require('../lib/writer-driven').mark((text,values)=>lab.admin.query(text,values),{table,consumer:store.consumer},lab.A,{source:'clock',at});
 const finish=(observed,extra={})=>scope.withTenant(lab.A,()=>store.complete(lab.A,{readTenant:lab.A,observed,identity:'a'.repeat(64),result:result(),...extra}));
 for(const [name,beganAt]of [['fixed',2000],['red control: no begin time (the old carry)',undefined]])
 it('carries the pending mark at or before every input the completion left uncovered ('+name+')',async()=>{
  await writerMark(1000);await finish(await store.begin(lab.A));assert.equal((await row(lab.A)).work_pending_at,null);
  const observed=await store.begin(lab.A);
  await writerMark(3000);await writerMark(5000);
  const second=await finish(observed,beganAt===undefined?{}:{beganAt});
  const carried=Number((await row(lab.A)).work_pending_at);
  const third=await finish(await store.begin(lab.A));
  if(beganAt===undefined){assert.equal(carried,5000,'COUNTEREXAMPLE_NOT_REPRODUCED');assert.equal(third.coveredAt,5000);return;}
  assert(carried<=3000,'CARRY_PASSED_OLDER_INPUT '+carried);
  assert.equal(second.coveredAt,null,'UNCOVERED_INPUT_REPORTED_COVERED');
  assert(third.coveredAt<=3000,'OLDEST_UNCOVERED_LAG_UNDERSTATED '+third.coveredAt);assert.equal(third.pendingAt,null);
 });
 it('counts a completion whose COMMIT fails after its body ran, and not an ordinary refusal (all-input M1)',async()=>{
  const metrics=require('../lib/metrics');metrics.configure(['evaluator'],{NS_METRICS:'true'});
  const unobserved=async()=>Number(((await metrics.current.text()).split('\n').find(line=>line.startsWith('nightscout_evaluator_completion_unobserved_total{'))||' 0').split(' ').pop());
  const fn='"'+lab.replayNamespace+'".r2_fail_at_commit';
  try{
   await writerMark(1000);
   await assert.rejects(finish({clock:'9'}),/EVALUATOR_COMPLETION_VERSION_REFUSED/);
   assert.equal(await unobserved(),0,'ORDINARY_REFUSAL_COUNTED');
   await lab.admin.query('CREATE FUNCTION '+fn+'() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION \'R2_COMMIT_FAILS\'; END$$');
   await lab.admin.query('CREATE CONSTRAINT TRIGGER r2_fail_at_commit AFTER UPDATE ON '+table+' DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.work_pending_at IS DISTINCT FROM OLD.work_pending_at) EXECUTE FUNCTION '+fn+'()');
   await assert.rejects(finish(await store.begin(lab.A)),/R2_COMMIT_FAILS/);
   assert.equal(await unobserved(),1,'UNCONFIRMED_COMMIT_NOT_COUNTED');
  }finally{await lab.admin.query('DROP TRIGGER IF EXISTS r2_fail_at_commit ON '+table);await lab.admin.query('DROP FUNCTION IF EXISTS '+fn+'()');metrics.reset();}
 });
 // Kept gate (C6(3) round 6, D5 C'): a completion writes only the row of the tenant bound when its input was
 // read. Completing B with A's result refuses before any statement and leaves B's row unchanged. Red control:
 // the same store without the guard writes A's computed output into B's row.
 it('refuses to complete tenant B with a result read under tenant A; without the guard the output lands in B (red)',async()=>{
  await store.observe(lab.B,'clock','1');const before=await row(lab.B);
  const misplaced=()=>scope.withTenant(lab.B,()=>store.complete(lab.B,{readTenant:lab.A,observed:{clock:'1'},identity:'a'.repeat(64),result:{...result(),readTenant:lab.A}}));
  await assert.rejects(misplaced(),/EVALUATOR_COMPLETION_TENANT_REFUSED/);
  await assert.rejects(scope.withTenant(lab.B,()=>store.complete(lab.B,{observed:{clock:'1'},identity:'a'.repeat(64),result:result()})),/EVALUATOR_COMPLETION_TENANT_REFUSED/,'a result with no bound tenant refuses');
  assert.deepEqual(await row(lab.B),before,'B_ROW_UNCHANGED');
  const fs=require('node:fs'),vm=require('node:vm'),{createRequire}=require('node:module');
  const file=require.resolve('../lib/pgstream/typed-checkpoint'),source=fs.readFileSync(file,'utf8'),needle="if(readTenant!==tenant)throw Object.assign(new Error('EVALUATOR_COMPLETION_TENANT_REFUSED'),{code:'EVALUATOR_COMPLETION_TENANT_REFUSED'});";
  assert.equal(source.split(needle).length,2);
  const unguarded={exports:{}};vm.runInThisContext('(function(require,module,exports){'+source.replace(needle,'')+'\n})',{filename:file})(createRequire(file),unguarded,unguarded.exports);
  await store.close();store=unguarded.exports.create({connection:lab.reader,namespace:lab.replayNamespace,consumer:'evaluator-typed',maxBytes:4194304,timeIntervalMs:60000});await store.own(()=>{});await store.admit([lab.A,lab.B]);
  await misplaced();
  assert.notEqual((await row(lab.B)).output_digest,before.output_digest,'RED_CONTROL: the unguarded store wrote A\'s output under B');
 });
 // Contract C2(2): the stored output holds no frame and no window rows; a cold read is the stored output.
 it('stores and reads back the computed results only',async()=>{await store.observe(lab.A,'clock','1');const first=await scope.withTenant(lab.A,()=>store.complete(lab.A,{readTenant:lab.A,observed:{clock:'1'},identity:'a'.repeat(64),result:result()}));const stored=(await row(lab.A)).projection[0].output;for(const key of ['frame','rows','encodedRows'])assert.equal(Object.hasOwn(stored,key)||Object.hasOwn(stored.result,key),false,'STORED_OUTPUT_HOLDS_NO_'+key.toUpperCase());const cold=await store.output(lab.A,'a'.repeat(64));assert.deepEqual(cold,JSON.parse(JSON.stringify(first.output)));await store.observe(lab.A,'activity','1',false);await assert.rejects(store.output(lab.A,'a'.repeat(64)),/CONTROL_PENDING/);});
 // The runtime's cold loadOutput: one statement, so a completion landing
 // between two reads cannot label one revision's body with another's version.
 it('reads a cold output in one statement from one snapshot',async()=>{
  const queries=[];let between=null;
  const reader={...lab.reader,async query(text,values){const result=await lab.reader.query(text,values);if(String(text).includes('tenant_consumer_checkpoint')){queries.push(text);if(between){const step=between;between=null;await step();}}return result;}};
  await store.close();store=create({connection:reader,namespace:lab.replayNamespace,consumer:'evaluator-typed',maxBytes:4194304,timeIntervalMs:60000,typed:true});await store.own(()=>{});await store.admit([lab.A,lab.B]);
  await store.observe(lab.A,'clock','1');const one=result();delete one.encodedRows;
  const first=await scope.withTenant(lab.A,()=>store.complete(lab.A,{readTenant:lab.A,observed:{clock:'1'},identity:'a'.repeat(64),result:one}));
  queries.length=0;const cold=await store.output(lab.A,'a'.repeat(64));
  assert.equal(queries.length,1,'COLD_OUTPUT_ONE_STATEMENT');assert.deepEqual(cold.result.properties,one.properties);assert.equal(cold.outputRevision,first.output.outputRevision);
  await store.observe(lab.A,'clock','2');const two={...result(),properties:{bgnow:150},frame:{sgvs:[{mgdl:150}],lastUpdated:20}};delete two.encodedRows;
  let second;between=()=>scope.withTenant(lab.A,async()=>{second=await store.complete(lab.A,{readTenant:lab.A,observed:{clock:'2'},identity:'a'.repeat(64),result:two});});
  const raced=await store.output(lab.A,'a'.repeat(64));
  assert(second?.changed,'COMPLETION_INTERLEAVED_AFTER_FIRST_STATEMENT');
  const body=raced.outputRevision===first.output.outputRevision?one:two;
  assert.deepEqual(raced.result.properties,body.properties,'COLD_OUTPUT_TORN_ACROSS_REVISIONS');
 });
 it('persists and reuses row-free clinical completion through cold output recovery',async()=>{
  await store.observe(lab.A,'clock','1');const clinical=result();delete clinical.encodedRows;
  const first=await scope.withTenant(lab.A,()=>store.complete(lab.A,{readTenant:lab.A,observed:{clock:'1'},identity:'a'.repeat(64),result:clinical}));
  const stored=(await row(lab.A)).projection[0].output;
  assert.equal(Object.hasOwn(stored,'rows'),false,'STREAM_OUTPUT_MUST_NOT_PERSIST_RAW_PROJECTION');assert.equal(Object.hasOwn(stored,'frame'),false);
  const cold=await store.output(lab.A,'a'.repeat(64));assert.equal(cold.rows,undefined);assert.equal(cold.frame,undefined);
  const same=await scope.withTenant(lab.A,()=>store.complete(lab.A,{readTenant:lab.A,observed:{clock:'1'},identity:'a'.repeat(64),result:clinical}));
  assert.equal(same.changed,false);assert.deepEqual(same.output,cold);assert.deepEqual((await row(lab.A)).projection[0].output,stored);
 });
 it('detects a removed actual typed UPDATE grant and succeeds only after restoration',async()=>{await lab.admin.query('REVOKE UPDATE(work_observed) ON '+table+' FROM "'+lab.readerRole+'"');try{await assert.rejects(store.observe(lab.A,'clock','1'),error=>error.code==='42501');assert.deepEqual(await store.begin(lab.A),{});}finally{await lab.admin.query('GRANT UPDATE(work_observed) ON '+table+' TO "'+lab.readerRole+'"');}await store.observe(lab.A,'clock','1');assert.deepEqual(await store.begin(lab.A),{clock:'1'});});
 // Prototype compatibility is retired: preserve old data on refusal, never promote it.
 it('refuses nonempty old work without transferring or altering its payload',async()=>{
  const state={kind:'evaluator-work-v1',output:{synthetic:'x'.repeat(1048576)}};
  await lab.admin.query('UPDATE '+table+' SET work_version=0,projection=$2::jsonb WHERE tenant_id=$1 AND consumer=$3',[lab.A,JSON.stringify([state]),store.consumer]);
  const before=await row(lab.A);let transferred=0;
  const pool={async connect(){return {async query(...args){const result=await lab.admin.query(...args);if(String(args[0]).startsWith('SELECT tenant_id'))transferred+=Buffer.byteLength(JSON.stringify(result.rows));return result;},release(){}};}};
  await assert.rejects(require('../lib/pgstream/work-state').admit({pool,observeBackend:async()=>{},table:lab.replayNamespace+'.tenant_consumer_checkpoint',consumer:store.consumer,digest:store.digest,tenants:[lab.A]}),/EVALUATOR_OUTPUT_CONTRACT/);
  assert(transferred<1024,'ADMISSION_MUST_NOT_TRANSFER_CLINICAL_OUTPUT');assert.deepEqual(await row(lab.A),before);
 });
 it('admits a new live tenant without restarting or rereading the existing roster and caps each admission page',async()=>{
  const tenants=Array.from({length:65},(_,i)=>'00000000-0000-4000-8000-'+String(i+1).padStart(12,'0'));
  await lab.admin.query('INSERT INTO '+table+' (tenant_id,consumer,contract_digest,checkpoint) SELECT tenant,$2,$3,0 FROM unnest($1::uuid[]) AS tenant',[tenants,store.consumer,store.digest]);await assert.rejects(store.begin(tenants[64]),/OUTPUT_CONTRACT/);const pages=[];
  const pool={async connect(){return {async query(...args){if(String(args[0]).startsWith('SELECT tenant_id'))pages.push(args[1][1].length);return lab.admin.query(...args);},release(){}};}};
  await require('../lib/pgstream/work-state').admit({pool,observeBackend:async()=>{},table:lab.replayNamespace+'.tenant_consumer_checkpoint',consumer:store.consumer,digest:store.digest,tenants});assert.deepEqual(pages,[64,1]);assert.deepEqual(await store.begin(tenants[64]),{});await store.observe(tenants[64],'clock','9007199254740993');assert.deepEqual(await store.begin(tenants[64]),{clock:'9007199254740993'});assert.deepEqual(await store.begin(lab.A),{});
 });
 it('commits each control generation as a monotone delivery obligation with no evaluator ACK surface',async()=>{await store.observe(lab.A,'activity','1',true);await store.observe(lab.A,'policy','1');assert.equal((await row(lab.A)).delivery_revision,'2');await store.observe(lab.A,'policy','1');assert.equal((await row(lab.A)).delivery_revision,'2','DUPLICATE_IS_NO_NEW_OBLIGATION');for(const retired of ['deliveries','acknowledge'])assert.equal(store[retired],undefined,'RETIRED '+retired);assert.equal((await row(lab.A)).delivery_ack_revision,'0');});
 // Durable M1 (lane m1-durable, 2026-11-21): the completion UPDATE that clears
 // or raises the writer's mark also counts that mark's lag on the row, so the
 // count commits or rolls back with the mark (lib/pgstream/completion-lag.js).
 // Decision checkpoint-completion-no-row-lock-across-client-work (lane EC,
 // basis lane T2: a 1,204 ms hold made the api's writer-pending-mark miss its
 // 1 s deadline). Completion reads without a lock, builds, then writes with one
 // conditional UPDATE; zero rows re-reads and recomputes, a bounded number of times.
 describe('completion holds no checkpoint row lock across client work',function(){
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawn}=require('node:child_process'),{Client}=require('pg');
  const COMPLETION_UPDATE=/^UPDATE \S+\.tenant_consumer_checkpoint SET checkpoint=\$3,/;
  // `between` runs just before the completion's checkpoint UPDATE, after the
  // output is built: once, or before every attempt.
  const interposed=(between,{every=false}={})=>{let armed=true;const sent=[];return {sent,connection:{...lab.reader,async query(text,values){if(COMPLETION_UPDATE.test(String(text))){sent.push(text);if(armed){armed=every;await between();}}return lab.reader.query(text,values);}}};};
  const on=async connection=>{await store.close();store=create({connection,namespace:lab.replayNamespace,consumer:'evaluator-typed',maxBytes:4194304,timeIntervalMs:60000,typed:true});await store.own(()=>{});await store.admit([lab.A,lab.B]);};
  const finish=observed=>scope.withTenant(lab.A,()=>store.complete(lab.A,{readTenant:lab.A,observed,identity:'a'.repeat(64),result:result()}));
  // Another session that gives up on a row lock after 2 s instead of waiting
  // on this test's own open transaction (the locking read before the fix).
  const other=async(text,values)=>{const client=new Client({connectionString:process.env.NS_TEST_POSTGRES_ADMIN_URI});await client.connect();try{await client.query("SET lock_timeout='2s'");return await client.query(text,values);}finally{await client.end();}};
  const otherMark=at=>require('../lib/writer-driven').mark(other,{table,consumer:store.consumer},lab.A,{source:'clock',at});
  it('an api pending mark meets its 1 s deadline while the evaluator loop is blocked 1.2 s between building and writing the output',async()=>{
   const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ec-mark-')),trigger=path.join(dir,'go');let out='';
   const child=spawn(process.execPath,[require.resolve('./fixtures/pending-mark-process'),trigger,table,store.consumer,lab.A,'4000'],{env:process.env,stdio:['ignore','pipe','inherit']});
   child.stdout.on('data',chunk=>{out+=chunk;});
   const line=async match=>{for(const until=Date.now()+15000;Date.now()<until;await new Promise(resolve=>setTimeout(resolve,5))){const found=out.split('\n').find(match);if(found!==undefined)return found;}throw new Error('PENDING_MARK_PROCESS_SILENT '+out);};
   try{
    await line(text=>text==='ready');
    const port=interposed(()=>{fs.writeFileSync(trigger,'');for(const until=Date.now()+1200;Date.now()<until;);});await on(port.connection);
    await store.observe(lab.A,'clock','1');
    const done=await finish(await store.begin(lab.A));
    const marked=JSON.parse(await line(text=>text.startsWith('{')));
    assert.equal(marked.error,null,'API_MARK_MISSED_ITS_DEADLINE '+JSON.stringify(marked));
    assert(marked.ms<1000,'API_MARK_WAITED '+marked.ms);
    const stored=await row(lab.A);
    assert.equal(stored.work_completed[0],'1');assert.equal(stored.work_observed[0],'2','MARK_LOST');
    assert.equal(stored.work_pending_at,'4000','NEWER_INPUT_LEFT_OWED');assert.equal(done.pendingAt,4000);
    assert.equal(port.sent.length,2,'REREAD_AND_RECOMPUTED');
   }finally{child.kill();fs.rmSync(dir,{recursive:true,force:true});}
  });
  it('re-reads and writes the newer versions when a mark lands between the read and the write',async()=>{
   const port=interposed(()=>otherMark(4000));await on(port.connection);
   await store.observe(lab.A,'clock','1');const observed=await store.begin(lab.A);
   const done=await finish(observed);
   const stored=await row(lab.A);
   assert.equal(port.sent.length,2,'REREAD_AND_RECOMPUTED');
   assert.equal(stored.work_completed[0],'1');assert.equal(stored.work_observed[0],'2');assert.equal(stored.work_observed_at[0],'4000');
   assert.equal(stored.work_pending_at,'4000');assert.equal(done.pendingAt,4000);assert.equal(done.coveredAt,null,'NEWER_INPUT_REPORTED_COVERED');
   assert.equal(stored.output_revision,'1');assert.equal(stored.delivery_revision,'1','ONE_WRITE_ONE_OBLIGATION');
  });
  it('still refuses a version regression found on the re-read, and writes nothing',async()=>{
   const port=interposed(()=>other('UPDATE '+table+' SET work_observed[1]=5,work_completed[1]=5 WHERE consumer=$1 AND tenant_id=$2',[store.consumer,lab.A]));await on(port.connection);
   await store.observe(lab.A,'clock','1');const observed=await store.begin(lab.A);
   await assert.rejects(finish(observed),/EVALUATOR_COMPLETION_VERSION_REFUSED/);
   const stored=await row(lab.A);
   assert.equal(stored.work_completed[0],'5');assert.equal(stored.output_revision,'0');assert.equal(stored.output_digest,null);assert.equal(stored.delivery_revision,'0');
  });
  it('refuses as contended after a bounded number of conditional writes, writing nothing',async()=>{
   let at=4000;const port=interposed(()=>otherMark(at++),{every:true});await on(port.connection);
   await store.observe(lab.A,'clock','1');const observed=await store.begin(lab.A);
   await assert.rejects(finish(observed),/EVALUATOR_COMPLETION_CONTENDED/);
   assert.equal(port.sent.length,4,'BOUNDED_ATTEMPTS');
   const stored=await row(lab.A);
   assert.equal(stored.work_completed[0],null);assert.equal(stored.output_revision,'0');assert.equal(stored.work_observed[0],'5','EVERY_MARK_KEPT');
  });
 });
 describe('durable completion lag on the work row',function(){
  const lagOf=async tenant=>{const r=(await lab.admin.query('SELECT work_pending_at::text AS pending,work_completed_at::text AS completed,lag_count::text AS count,lag_sum_ms::text AS sum,lag_max_ms::text AS max,lag_buckets::text[] AS buckets,lag_over_120s::text AS over,lag_negative::text AS negative FROM '+table+' WHERE consumer=$1 AND tenant_id=$2',[store.consumer,tenant])).rows[0];return {...r,count:Number(r.count),sum:Number(r.sum),max:Number(r.max),buckets:r.buckets.map(Number),over:Number(r.over),negative:Number(r.negative)};};
  const mark=at=>require('../lib/writer-driven').mark((text,values)=>lab.admin.query(text,values),{table,consumer:store.consumer},lab.A,{source:'clock',at});
  const finish=(observed,extra={},target=store)=>scope.withTenant(lab.A,()=>target.complete(lab.A,{readTenant:lab.A,observed,identity:'a'.repeat(64),result:result(),...extra}));
  const only=(index,n=1)=>Array.from({length:10},(_,i)=>i===index-1?n:0);
  it('migration 0010 brings a schema built by the previous catalogue forward; existing rows read zero observations',async()=>{
   const current=require('../migrations/candidates/postgres-evaluator-work-v2.json');
   // The catalogue before 0010 (round 6 appends 0011_evaluator_slice_scans after it).
   const previous={...current,migrations:current.migrations.filter(m=>m.name<'0010')};
   assert.equal(previous.migrations.length,current.migrations.length-2);assert.deepEqual(current.migrations.slice(-2).map(m=>m.name),['0010_evaluator_completion_lag','0011_evaluator_slice_scans']);
   const namespace=lab.replayNamespace+'_m1seed',seed='"'+namespace+'".tenant_consumer_checkpoint',uri=process.env.NS_TEST_POSTGRES_ADMIN_URI;
   await lab.admin.query('CREATE SCHEMA "'+namespace+'"');
   try{
    await run('up',{direct:true,connectionString:uri,namespace,catalogue:previous});
    await lab.admin.query(`INSERT INTO ${seed} (tenant_id,consumer,contract_digest,checkpoint,projection,work_version,work_observed,work_completed,work_observed_at,work_pending_at,work_completed_at)
     VALUES ($1,'evaluator-seed-completed',$2,0,'[{"kind":"evaluator-work-v2","output":null}]'::jsonb,2,'{4,NULL,NULL,NULL,NULL,1}','{3,NULL,NULL,NULL,NULL,1}','{7,NULL,NULL,NULL,NULL,1}',7,5)`,[lab.A,'a'.repeat(64)]);
    const columns=async()=>(await lab.admin.query("SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='tenant_consumer_checkpoint' AND column_name LIKE 'lag\\_%' ORDER BY column_name",[namespace])).rows.map(r=>r.column_name);
    assert.deepEqual(await columns(),[]);
    await run('up',{direct:true,connectionString:uri,namespace,catalogue:current});
    assert.deepEqual(await columns(),[...require('../lib/pgstream/completion-lag').COLUMNS].sort());
    const row=(await lab.admin.query('SELECT work_pending_at::text AS pending,lag_count::text AS count,lag_sum_ms::text AS sum,lag_max_ms::text AS max,lag_buckets::text AS buckets,lag_over_120s::text AS over,lag_negative::text AS negative FROM '+seed)).rows[0];
    assert.deepEqual(row,{pending:'7',count:'0',sum:'0',max:'0',buckets:'{0,0,0,0,0,0,0,0,0,0}',over:'0',negative:'0'},'EXISTING_ROW_DEFAULTS');
    const ledger=async()=>(await lab.admin.query('SELECT name FROM "'+namespace+'".schema_migrations ORDER BY name')).rows.map(r=>r.name);
    assert.equal((await ledger()).at(-1),'0011_evaluator_slice_scans');const applied=(await ledger()).length;
    await run('up',{direct:true,connectionString:uri,namespace,catalogue:current});assert.equal((await ledger()).length,applied,'REPEAT_UP_IS_A_NO_OP');
   }finally{await lab.admin.query('DROP SCHEMA IF EXISTS "'+namespace+'" CASCADE');}
  });
  it('a covering completion counts the lag of the mark it clears, once, from the oldest mark',async()=>{
   const zero=await lagOf(lab.A);assert.deepEqual([zero.count,zero.sum,zero.max,zero.over,zero.negative,zero.buckets],[0,0,0,0,0,only(0)],'NEW_ROW_READS_ZERO');
   const t=Date.now();await mark(t-4000);await mark(t-1000);
   assert.equal((await lagOf(lab.A)).pending,String(t-4000),'MARK_KEEPS_THE_OLDEST');
   const done=await finish(await store.begin(lab.A));const row=await lagOf(lab.A);
   const expected=Number(row.completed)-(t-4000);
   assert.equal(row.pending,null);assert.equal(done.coveredAt,t-4000);
   assert.equal(row.count,1,'COVERING_COMPLETION_NOT_COUNTED_ONCE');
   assert.equal(row.sum,expected,'LAG_FROM_WRONG_MARK '+row.sum+' != '+expected);assert.equal(row.max,expected);assert.equal(done.durableLagMs,expected);
   assert.deepEqual(row.buckets,only(5),'BUCKET '+row.buckets);assert.equal(row.over,0);assert.equal(row.negative,0);
  });
  it('a completion that covers nothing new adds nothing',async()=>{
   await mark(Date.now()-2000);const observed=await store.begin(lab.A);await finish(observed);const first=await lagOf(lab.A);assert.equal(first.count,1);
   await mark(Date.now());const stale=await finish(observed);
   const after=await lagOf(lab.A);assert.notEqual(after.pending,null,'INPUT_STILL_OWED');
   assert.deepEqual([after.count,after.sum,after.max,after.buckets],[first.count,first.sum,first.max,first.buckets],'NON_COVERING_COMPLETION_COUNTED');
   assert.equal(stale.coveredAt,null);assert.equal(stale.durableLagMs,null);
  });
  it('counts over 120 s and a mark ahead of the completion clock (observed as 0)',async()=>{
   await mark(Date.now()-130000);await finish(await store.begin(lab.A));
   let row=await lagOf(lab.A);assert.equal(row.count,1);assert.equal(row.over,1,'OVER_DEADLINE_NOT_COUNTED');assert.deepEqual(row.buckets,only(10));assert(row.max>120000);
   const sum=row.sum;await mark(Date.now()+60000);await finish(await store.begin(lab.A));
   row=await lagOf(lab.A);assert.equal(row.count,2);assert.equal(row.negative,1,'NEGATIVE_NOT_COUNTED');assert.equal(row.sum,sum,'NEGATIVE_ADDED_TO_SUM');assert.deepEqual(row.buckets,[1,0,0,0,0,0,0,0,0,1]);assert.equal(row.over,1);
  });
  it('a COMMIT that fails after the UPDATE leaves both the mark and the lag unchanged',async()=>{
   const fn='"'+lab.replayNamespace+'".m1_fail_at_commit';
   try{
    await mark(Date.now()-3000);const before=await lagOf(lab.A);
    await lab.admin.query('CREATE FUNCTION '+fn+'() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION \'M1_COMMIT_FAILS\'; END$$');
    await lab.admin.query('CREATE CONSTRAINT TRIGGER m1_fail_at_commit AFTER UPDATE ON '+table+' DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.work_pending_at IS DISTINCT FROM OLD.work_pending_at) EXECUTE FUNCTION '+fn+'()');
    await assert.rejects(finish(await store.begin(lab.A)),/M1_COMMIT_FAILS/);
    assert.deepEqual(await lagOf(lab.A),before,'ROLLED_BACK_COMPLETION_CHANGED_THE_ROW');
   }finally{await lab.admin.query('DROP TRIGGER IF EXISTS m1_fail_at_commit ON '+table);await lab.admin.query('DROP FUNCTION IF EXISTS '+fn+'()');}
   await finish(await store.begin(lab.A));assert.equal((await lagOf(lab.A)).count,1,'COUNTED_ONCE_AFTER_THE_TRIGGER_IS_GONE');
  });
  it('a completion fenced by the restore generation counts nothing; the current generation counts once',async()=>{
   const windows='"'+lab.replayNamespace+'".tenant_lifecycle_windows';let fenced;
   try{
    await lab.admin.query('CREATE TABLE '+windows+' (tenant_id uuid PRIMARY KEY, generation bigint NOT NULL, lock_key bigint NOT NULL)');
    await lab.admin.query('GRANT SELECT ON '+windows+' TO "'+lab.readerRole+'"');
    await lab.admin.query('INSERT INTO '+windows+' VALUES ($1,2,4242)',[lab.A]);
    fenced=create({connection:lab.reader,namespace:lab.replayNamespace,consumer:'evaluator-typed',maxBytes:4194304,timeIntervalMs:60000,typed:true,generationFence:{table:windows}});
    await store.close();await fenced.own(()=>{});
    await mark(Date.now()-3000);const before=await lagOf(lab.A);
    await assert.rejects(finish(await fenced.begin(lab.A),{restoreGeneration:'1'},fenced),/EVALUATOR_COMPLETION_RESTORE_REFUSED/);
    assert.deepEqual(await lagOf(lab.A),before,'FENCED_COMPLETION_CHANGED_THE_ROW');
    await finish(await fenced.begin(lab.A),{restoreGeneration:'2'},fenced);
    const row=await lagOf(lab.A);assert.equal(row.pending,null);assert.equal(row.count,1);
   }finally{await fenced?.close();await lab.admin.query('DROP TABLE IF EXISTS '+windows);}
  });
 });
});
