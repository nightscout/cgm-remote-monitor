'use strict';
// The evaluator checkpoint's value checks and current-format admission, on actual PostgreSQL (baseline 0005).
const assert=require('node:assert/strict');
const tenantScope=require('../lib/storage/tenant-scope');
const {Pool}=require('pg');
const {optInSuite}=require('./support/opt-in');
const baseline=require('./support/postgres-baseline');
optInSuite(process.env.NS_PGSTREAM_ROLE_TEST==='1'&&!!process.env.NS_TEST_POSTGRES_ADMIN_URI,'NS_PGSTREAM_ROLE_TEST=1 with NS_TEST_POSTGRES_ADMIN_URI')('typed evaluator checkpoint on actual PostgreSQL',function(){
 this.timeout(30000);
 const tenant='00000000-0000-0000-0000-000000000001',table='nightscout.tenant_consumer_checkpoint';
 let lab,admin,admissionPool,tenancyMode;
 before(async()=>{tenancyMode=tenantScope.getTenancyMode();tenantScope.setTenancyMode('multi');lab=await baseline.open();admin=lab.admin;});
 after(async()=>{if(tenancyMode)tenantScope.setTenancyMode(tenancyMode);await admissionPool?.end();if(lab)await lab.close();});
 it('rejects a version without its arrays, a completion beyond its observation, and out-of-range output counters',async()=>{
  await admin.query(`INSERT INTO ${table} (tenant_id,consumer,contract_digest,checkpoint) VALUES ($1,'evaluator-native-completed',$2,0)`,[tenant,'a'.repeat(64)]);
  const invalid=["work_version=2","work_observed=ARRAY[1,NULL,NULL,NULL,NULL,NULL]::bigint[],work_completed=ARRAY[2,NULL,NULL,NULL,NULL,NULL]::bigint[]","output_revision=9007199254740992","output_restore_generation=0"];
  for(const set of invalid)await assert.rejects(admin.query(`UPDATE ${table} SET ${set} WHERE tenant_id=$1`,[tenant]),error=>error.code==='23514');
  await admin.query(`UPDATE ${table} SET work_due_at=8573 WHERE tenant_id=$1`,[tenant]);
  assert.equal((await admin.query(`SELECT work_due_at::text AS due FROM ${table} WHERE tenant_id=$1`,[tenant])).rows[0].due,'8573');
  await admin.query(`UPDATE ${table} SET work_observed=ARRAY[9007199254740993,NULL,9223372036854775807,NULL,NULL,NULL]::bigint[],output_restore_generation=9223372036854775807 WHERE tenant_id=$1`,[tenant]);
  const captured=(await admin.query(`SELECT work_observed,output_restore_generation FROM ${table} WHERE tenant_id=$1`,[tenant])).rows[0];assert.deepEqual(captured.work_observed,['9007199254740993',null,'9223372036854775807',null,null,null]);assert.equal(captured.output_restore_generation,'9223372036854775807');
 });
 it('initializes only a fresh current-format row and refuses legacy progress unchanged',async()=>{
  const work=require('../lib/pgstream/work-state');admissionPool=new Pool({connectionString:await lab.login('evaluator'),max:1});
  const consumer='evaluator-admit-completed',digest='b'.repeat(64),options={pool:admissionPool,observeBackend:async()=>{},consumer,digest,tenants:[tenant]};
  await admin.query(`INSERT INTO ${table} (tenant_id,consumer,contract_digest,checkpoint) VALUES ($1,$2,$3,0)`,[tenant,consumer,digest]);
  await work.admit(options);const before=(await admin.query(`SELECT * FROM ${table} WHERE consumer=$1`,[consumer])).rows[0];assert.equal(before.work_version,2);assert.deepEqual(before.work_observed,[null,null,null,null,null,null]);
  await work.admit(options);assert.deepEqual((await admin.query(`SELECT * FROM ${table} WHERE consumer=$1`,[consumer])).rows[0],before);
  await admin.query(`UPDATE ${table} SET work_version=0,projection=$2::jsonb WHERE consumer=$1`,[consumer,JSON.stringify([{kind:'evaluator-work-v1',observed:{clock:'9007199254740993'}}])]);
  const legacy=(await admin.query(`SELECT * FROM ${table} WHERE consumer=$1`,[consumer])).rows[0];await assert.rejects(work.admit(options),/EVALUATOR_OUTPUT_CONTRACT/);assert.deepEqual((await admin.query(`SELECT * FROM ${table} WHERE consumer=$1`,[consumer])).rows[0],legacy);
 });
});
