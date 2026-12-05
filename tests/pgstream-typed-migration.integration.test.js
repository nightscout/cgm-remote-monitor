'use strict';
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const tenantScope=require('../lib/storage/tenant-scope');
const {Client,Pool}=require('pg');
const {optInSuite}=require('./support/opt-in');
const {run}=require('../lib/migrations/postgres');
const catalogue=require('../lib/migrations/catalogue');
const candidate=require('../migrations/candidates/postgres-evaluator-work-v2.json');
optInSuite(process.env.NS_PGSTREAM_ROLE_TEST==='1'&&!!process.env.NS_TEST_POSTGRES_ADMIN_URI,'NS_PGSTREAM_ROLE_TEST=1 with disposable NS_TEST_POSTGRES_ADMIN_URI')('typed evaluator catalogue on actual PostgreSQL',function(){
 this.timeout(30000);
 const namespace='typed_work_'+crypto.randomBytes(6).toString('hex'),tenant='00000000-0000-0000-0000-000000000001';
 const table='"'+namespace+'".tenant_consumer_checkpoint';
 let admin,connected=false,admissionPool,tenancyMode;
 const migrate=()=>run('up',{direct:true,connectionString:process.env.NS_TEST_POSTGRES_ADMIN_URI,namespace,catalogue:candidate});
 before(async()=>{tenancyMode=tenantScope.getTenancyMode();tenantScope.setTenancyMode('multi');admin=new Client({connectionString:process.env.NS_TEST_POSTGRES_ADMIN_URI,connectionTimeoutMillis:5000});await admin.connect();connected=true;});
 after(async()=>{if(tenancyMode)tenantScope.setTenancyMode(tenancyMode);await admissionPool?.end();if(admin){try{if(connected)await admin.query('DROP SCHEMA IF EXISTS "'+namespace+'" CASCADE');}finally{await admin.end();}}});
 it('applies the appended DDL and replays the exact ledger without changing it',async()=>{
  const first=await migrate();assert.deepEqual(first.done,candidate.migrations.map(m=>m.name));
  const ledger=await admin.query('SELECT name,checksum FROM "'+namespace+'".schema_migrations ORDER BY name');
  const second=await migrate();assert.deepEqual(second.done,[]);
  assert.deepEqual((await admin.query('SELECT name,checksum FROM "'+namespace+'".schema_migrations ORDER BY name')).rows,ledger.rows);
  assert.deepEqual(candidate.migrations[0],require('../migrations/candidates/postgres-consumer-checkpoint-v1.json').migrations[0]);
 });
 it('rejects reordered versions, malformed arrays, early epoch overflow and delivery ACK beyond production',async()=>{
  await admin.query(`INSERT INTO ${table} (tenant_id,consumer,contract_digest,checkpoint) VALUES ($1,'evaluator-native-completed',$2,0)`,[tenant,'a'.repeat(64)]);
  const invalid=["work_version=2","work_observed=ARRAY[1,2]::bigint[]","work_observed=ARRAY[1,NULL,NULL,NULL,NULL,NULL]::bigint[],work_completed=ARRAY[2,NULL,NULL,NULL,NULL,NULL]::bigint[]","work_due_at=8640000000000000","delivery_ack_revision=1","output_revision=9007199254740992","output_restore_generation=0"];
  for(const set of invalid)await assert.rejects(admin.query(`UPDATE ${table} SET ${set} WHERE tenant_id=$1`,[tenant]),error=>error.code==='23514');
  await admin.query(`UPDATE ${table} SET work_due_at=8573 WHERE tenant_id=$1`,[tenant]);
  assert.equal((await admin.query(`SELECT work_due_at::text AS due FROM ${table} WHERE tenant_id=$1`,[tenant])).rows[0].due,'8573');
  await admin.query(`UPDATE ${table} SET work_observed=ARRAY[9007199254740993,NULL,9223372036854775807,NULL,NULL,NULL]::bigint[],output_restore_generation=9223372036854775807 WHERE tenant_id=$1`,[tenant]);
  const captured=(await admin.query(`SELECT work_observed,output_restore_generation FROM ${table} WHERE tenant_id=$1`,[tenant])).rows[0];assert.deepEqual(captured.work_observed,['9007199254740993',null,'9223372036854775807',null,null,null]);assert.equal(captured.output_restore_generation,'9223372036854775807');
 });
 it('detects a removed SQL delivery-order control and restores its rejection',async()=>{
  await admin.query(`ALTER TABLE ${table} DROP CONSTRAINT evaluator_delivery_order`);
  try{await admin.query(`UPDATE ${table} SET delivery_ack_revision=1 WHERE tenant_id=$1`,[tenant]);assert.equal((await admin.query(`SELECT delivery_ack_revision::text AS ack FROM ${table} WHERE tenant_id=$1`,[tenant])).rows[0].ack,'1','broken schema must actually permit bad ACK');}
  finally{await admin.query(`UPDATE ${table} SET delivery_ack_revision=0 WHERE tenant_id=$1`,[tenant]);await admin.query(candidate.migrations[1].up.find(sql=>sql.includes('ADD CONSTRAINT evaluator_delivery_order')).replace('tenant_consumer_checkpoint',table));}
  await assert.rejects(admin.query(`UPDATE ${table} SET delivery_ack_revision=1 WHERE tenant_id=$1`,[tenant]),error=>error.code==='23514');
 });
 it('initializes only a fresh current-format row and refuses legacy progress unchanged',async()=>{
  const work=require('../lib/pgstream/work-state');admissionPool=new Pool({connectionString:process.env.NS_TEST_POSTGRES_ADMIN_URI,max:1});
  const consumer='evaluator-admit-completed',digest='b'.repeat(64),options={pool:admissionPool,observeBackend:async()=>{},table:namespace+'.tenant_consumer_checkpoint',consumer,digest,tenants:[tenant]};
  await admin.query(`INSERT INTO ${table} (tenant_id,consumer,contract_digest,checkpoint) VALUES ($1,$2,$3,0)`,[tenant,consumer,digest]);
  await work.admit(options);const before=(await admin.query(`SELECT * FROM ${table} WHERE consumer=$1`,[consumer])).rows[0];assert.equal(before.work_version,2);assert.deepEqual(before.work_observed,[null,null,null,null,null,null]);
  await work.admit(options);assert.deepEqual((await admin.query(`SELECT * FROM ${table} WHERE consumer=$1`,[consumer])).rows[0],before);
  await admin.query(`UPDATE ${table} SET work_version=0,projection=$2::jsonb WHERE consumer=$1`,[consumer,JSON.stringify([{kind:'evaluator-work-v1',observed:{clock:'9007199254740993'}}])]);
  const legacy=(await admin.query(`SELECT * FROM ${table} WHERE consumer=$1`,[consumer])).rows[0];await assert.rejects(work.admit(options),/EVALUATOR_OUTPUT_CONTRACT/);assert.deepEqual((await admin.query(`SELECT * FROM ${table} WHERE consumer=$1`,[consumer])).rows[0],legacy);
 });
 it('rejects a changed migration checksum',()=>{const broken=structuredClone(candidate);broken.migrations[1].checksum='0'.repeat(64);assert.throws(()=>catalogue.validateCatalogue(broken),/checksum mismatch/);});
});

// Physical delivery-progress SQL and COMMIT visibility. Realtime reads the
// evaluator's committed delivery_revision and owns completion and retry;
// lifecycle fencing uses the recording protocol fixture.
// Kept gate (round 6, maintainer 2026-12-01, option A): the evaluator checkpoint's forward migration 0011
// rewrites a populated round-5 table once, so the fillfactor holds on every existing page (read as rows per
// heap page from ctid, no extension needed). Red control: the same statements without the CLUSTER step leave
// the existing pages full. A lock that cannot be had in 5 s fails the migration cleanly (no ledger row) and
// a re-run applies it.
optInSuite(process.env.NS_PGSTREAM_ROLE_TEST==='1'&&!!process.env.NS_TEST_POSTGRES_ADMIN_URI,'NS_PGSTREAM_ROLE_TEST=1 with disposable NS_TEST_POSTGRES_ADMIN_URI')('evaluator checkpoint rewrite on a populated round-5 table (round 6, 0011)',function(){
 this.timeout(60000);
 const rewrite=require('../lib/pgstream/evaluator-checkpoint-rewrite-sql'),suffix=crypto.randomBytes(6).toString('hex');
 const prior={...candidate,migrations:candidate.migrations.filter(m=>m.name<rewrite.NAME)};
 const migrate=(namespace,selected)=>run('up',{direct:true,connectionString:process.env.NS_TEST_POSTGRES_ADMIN_URI,namespace,catalogue:selected});
 const names=['typed_rw_'+suffix,'typed_rw_red_'+suffix];let admin,blocker;
 before(async()=>{admin=new Client({connectionString:process.env.NS_TEST_POSTGRES_ADMIN_URI});await admin.connect();});
 after(async()=>{await blocker?.end().catch(()=>{});if(admin){try{for(const name of names)await admin.query('DROP SCHEMA IF EXISTS "'+name+'" CASCADE');}finally{await admin.end();}}});
 const table=namespace=>'"'+namespace+'".tenant_consumer_checkpoint';
 const perPage=async namespace=>Number((await admin.query('SELECT count(*)::float/count(DISTINCT (ctid::text::point)[0]) AS n FROM '+table(namespace))).rows[0].n);
 async function populate(namespace){
  await migrate(namespace,prior);
  await admin.query(`INSERT INTO ${table(namespace)} (tenant_id,consumer,contract_digest,checkpoint,work_version,work_observed,work_completed,work_observed_at,work_due_at,output_digest)
   SELECT ('00000000-0000-4000-8000-'||lpad(to_hex(i),12,'0'))::uuid,c,$1,0,2,ARRAY[1,1,1,1,1,1]::bigint[],ARRAY[1,1,1,1,1,1]::bigint[],ARRAY[1,1,1,1,1,1]::bigint[],1000+i,$1
   FROM generate_series(1,3000) i CROSS JOIN (VALUES ('evaluator-rw'),('evaluator-rw-completed')) v(c)`,['a'.repeat(64)]);
  return perPage(namespace);
 }
 it('rewrites existing pages to the fillfactor; without CLUSTER they stay full (red); a held lock fails it cleanly for a re-run',async()=>{
  const [green,red]=names;
  // Red control: the operation's statements without its CLUSTER step, in one transaction as the runner runs them.
  const full=await populate(red);
  await admin.query('BEGIN');
  try{await admin.query('SET LOCAL search_path TO "'+red+'", pg_catalog');for(const sql of rewrite.build({namespace:red}).filter(sql=>!sql.startsWith('CLUSTER ')&&!sql.endsWith('SET WITHOUT CLUSTER')))await admin.query(sql);await admin.query('COMMIT');}
  catch(error){await admin.query('ROLLBACK');throw error;}
  assert.equal(await perPage(red),full,'RED_CONTROL: without the rewrite the existing pages stay full');
  // A transaction holding a conflicting lock: the migration fails within its 5 s lock_timeout and applies nothing.
  assert.equal(await populate(green),full);
  blocker=new Client({connectionString:process.env.NS_TEST_POSTGRES_ADMIN_URI});await blocker.connect();
  await blocker.query('BEGIN');await blocker.query('LOCK TABLE '+table(green)+' IN ACCESS SHARE MODE');
  const started=Date.now();await assert.rejects(migrate(green,candidate),error=>error.code==='55P03'||/lock timeout/.test(String(error.message)));
  assert(Date.now()-started<15000,'LOCK_TIMEOUT_BOUNDS_THE_WAIT');
  const ledger=async()=>(await admin.query('SELECT name FROM "'+green+'".schema_migrations ORDER BY name')).rows.map(r=>r.name);
  assert.equal((await ledger()).includes(rewrite.NAME),false,'NOTHING_APPLIED');assert.equal(await perPage(green),full);
  await blocker.query('ROLLBACK');
  const second=await migrate(green,candidate);assert.deepEqual(second.done,[rewrite.NAME]);
  const after=await perPage(green);
  assert(after<=full*(rewrite.FILLFACTOR/100)+1,'FILLFACTOR_ON_EXISTING_PAGES '+after+' of '+full);
  const meta=(await admin.query("SELECT c.reloptions,(SELECT bool_or(i.indisclustered) FROM pg_index i WHERE i.indrelid=c.oid) AS clustered FROM pg_class c WHERE c.oid=$1::regclass",[table(green)])).rows[0];
  assert.deepEqual(meta.reloptions,['fillfactor='+rewrite.FILLFACTOR]);assert.equal(meta.clustered,false);
  assert.deepEqual((await admin.query("SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND tablename='tenant_consumer_checkpoint' ORDER BY 1",[green])).rows.map(r=>r.indexname),
   ['pgstream_evaluator_delivery','pgstream_evaluator_notification_pending','pgstream_evaluator_pending','pgstream_evaluator_slice','tenant_consumer_checkpoint_pkey']);
 });
});

optInSuite(process.env.NS_PGSTREAM_ROLE_TEST==='1'&&!!process.env.NS_TEST_POSTGRES_ADMIN_URI,'NS_PGSTREAM_ROLE_TEST=1 with disposable NS_TEST_POSTGRES_ADMIN_URI')('realtime receipt removal on actual PostgreSQL (decision D23)',function(){
 this.timeout(30000);
 const suffix=crypto.randomBytes(6).toString('hex'),namespace='typed_rt_'+suffix,source='typed_ev_'+suffix;
 const table='"'+namespace+'".tenant_consumer_checkpoint',obligations='"'+source+'".tenant_consumer_checkpoint';
 const current=require('../migrations/candidates/postgres-realtime-output-v2.json'),removal=require('../lib/pgstream/realtime-receipt-removal-sql');
 // The catalogue as a populated deployment holds it: everything before the removal.
 const prior={...current,migrations:current.migrations.filter(migration=>migration.name!==removal.NAME)};
 const migrate=(target,selected)=>run('up',{direct:true,connectionString:process.env.NS_TEST_POSTGRES_ADMIN_URI,namespace:target,catalogue:selected});
 let admin,connected=false;
 before(async()=>{admin=new Client({connectionString:process.env.NS_TEST_POSTGRES_ADMIN_URI,connectionTimeoutMillis:5000});await admin.connect();connected=true;});
 after(async()=>{if(admin){try{if(connected)for(const name of [namespace,source,namespace+'_new'])await admin.query('DROP SCHEMA IF EXISTS "'+name+'" CASCADE');}finally{await admin.end();}}});
 const shape=async()=>({file:(await admin.query("SELECT pg_relation_filenode($1::regclass) AS file",[table])).rows[0].file,
  triggers:(await admin.query('SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal AND n.nspname=ANY($1)',[[namespace,source]])).rows[0].n,
  functions:(await admin.query('SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1',[namespace])).rows[0].n,
  columns:(await admin.query('SELECT attname FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum',[table])).rows.map(row=>row.attname),
  indexes:(await admin.query("SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND tablename='tenant_consumer_checkpoint' ORDER BY 1",[namespace])).rows.map(row=>row.indexname)});
 it('removes the obligation triggers, function, owed index and receipt columns from a populated table without rewriting it',async()=>{
  assert.equal(current.migrations.at(-1).name,removal.NAME);assert.equal(prior.migrations.length,3);
  await migrate(namespace,prior);await migrate(source,candidate);
  // The deployment's DBA step installed the obligation under a name derived from its namespaces.
  const name='rt_obligation_'+crypto.randomBytes(16).toString('hex'),fn='"'+namespace+'".'+name;
  await admin.query('CREATE FUNCTION '+fn+'() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF TG_RELID=\''+obligations+'\'::regclass THEN UPDATE '+table+' SET output_target=NEW.delivery_revision WHERE tenant_id=NEW.tenant_id; RETURN NULL; END IF; RETURN NEW; END $$');
  await admin.query('CREATE TRIGGER rt_subscription_native BEFORE INSERT ON '+table+' FOR EACH ROW EXECUTE FUNCTION '+fn+'()');
  await admin.query('CREATE TRIGGER '+name+' AFTER UPDATE OF delivery_revision ON '+obligations+' FOR EACH ROW EXECUTE FUNCTION '+fn+'()');
  await admin.query('CREATE TRIGGER '+name+'_lifetime AFTER INSERT OR DELETE ON '+obligations+' FOR EACH ROW EXECUTE FUNCTION '+fn+'()');
  const digest='a'.repeat(64);
  await admin.query('INSERT INTO '+table+"(tenant_id,consumer,contract_digest,checkpoint) SELECT gen_random_uuid(),'realtime-native',$1,0 FROM generate_series(1,500)",[digest]);
  await admin.query('INSERT INTO '+obligations+"(tenant_id,consumer,contract_digest,checkpoint,work_version,work_observed,work_completed,work_observed_at) SELECT tenant_id,'evaluator-native-completed',$1,0,2,'{0,0,0,0,0,0}','{0,0,0,0,0,0}','{0,0,0,0,0,0}' FROM "+table,[digest]);
  await admin.query('UPDATE '+obligations+' SET delivery_revision=2');
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM '+table+' WHERE output_pending_tenant IS NOT NULL')).rows[0].n,500,'the installed obligation marks receipts before the migration');
  const populated=await shape();
  assert.equal(populated.triggers,3);assert.deepEqual(populated.indexes,['pgstream_realtime_owed','tenant_consumer_checkpoint_pkey']);
  assert.deepEqual((await migrate(namespace,current)).done,[removal.NAME]);
  const after=await shape();
  assert.equal(after.file,populated.file,'NO_REWRITE the table keeps its file');
  assert.equal(after.triggers,0,'the triggers on both checkpoint tables are gone');assert.equal(after.functions,0);
  assert.deepEqual(after.columns,['tenant_id','consumer','contract_digest','checkpoint','projection']);
  assert.deepEqual(after.indexes,['tenant_consumer_checkpoint_pkey']);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM '+table)).rows[0].n,500);
  // The evaluator keeps writing, and the ledger replays unchanged.
  await admin.query('UPDATE '+obligations+' SET delivery_revision=delivery_revision+1,output_revision=output_revision+1');
  assert.deepEqual((await migrate(namespace,current)).done,[]);
 });
 it('applies to a database that never held an obligation, and refuses changed removal SQL',async()=>{
  assert.equal((await migrate(namespace+'_new',current)).done.length,4);
  const broken=structuredClone(current);broken.migrations.at(-1).up[3]+=', DROP COLUMN projection';broken.migrations.at(-1).checksum=catalogue.checksum(broken.migrations.at(-1).up);
  assert.throws(()=>catalogue.validateCatalogue(broken),{code:'MIG_OPERATION_SQL'});
  assert.throws(()=>removal.build({namespace:'public'}),/REALTIME_RECEIPT_REMOVAL_BINDING/);
 });
});
// The typed delivery-snapshot suite retired with the stored frame (contract
// C2(2)): realtime reads its own window (C2(5)), not a stored frame.
