'use strict';
// Source/catalogue protocol only. Native CHECK/deparser/atomic DDL remain unmeasured.
// covers: lib/tenant-lifecycle/generation-domain.js
const assert=require('node:assert/strict');
const domain=require('../lib/tenant-lifecycle/generation-domain'),legacy=require('../lib/tenant-lifecycle/postgres-candidate.json'),helper=require('./fixtures/lifecycle-domain-profile');
const C='33333333-3333-4333-8333-333333333333',DOMAIN=domain.DOMAIN;
describe('selected lifecycle generation domain source capability',function(){
 it('keeps exact original migrations and appends the recommission link, one source-known validated CHECK and the restore-authority revocation policies',()=>{const selected=domain.catalogue(helper.profile());assert.deepEqual(selected.migrations.slice(0,legacy.migrations.length),legacy.migrations);assert.equal(selected.migrations.length,legacy.migrations.length+3);assert.equal(selected.migrations.at(-1).name,require('../lib/tenant-lifecycle/restore-authority').NAME);assert.equal(domain.constraint(),"CHECK ('4611686018427387902'::bigint >= generation)");const tail=selected.migrations.at(-2);assert.deepEqual(tail.up,["ALTER TABLE tenant_lifecycle_windows ADD CONSTRAINT tenant_lifecycle_complete_generation "+domain.constraint()]);require('../lib/migrations/catalogue').validateCatalogue(selected);assert.throws(()=>domain.catalogue(),/LIFECYCLE_SELECTION_REQUIRED/);assert.throws(()=>domain.catalogue(JSON.parse(JSON.stringify(helper.profile()))),{code:'LIFECYCLE_NATIVE_SELECTION_REQUIRED'});});
 it('rejects a selection bound to another control namespace',()=>{const p=helper.profile();assert.throws(()=>domain.bind(p,'different_window'),/LIFECYCLE_SELECTION_BINDING/);assert.throws(()=>domain.bind(JSON.parse(JSON.stringify(p)),'synthetic_window'),{code:'LIFECYCLE_NATIVE_SELECTION_REQUIRED'});assert.equal(domain.bind(p,'synthetic_window'),p);});
 it('preserves exact int8 bounds and separates active max from next-suspension headroom',()=>{assert.equal(domain.assertGeneration('9007199254740994'),'9007199254740994');assert.equal(domain.assertGeneration(DOMAIN.completeMaximum),DOMAIN.completeMaximum);assert.throws(()=>domain.assertGeneration(DOMAIN.completeMaximum,{next:true}),{code:'LIFECYCLE_GENERATION_DOMAIN_UNSUPPORTED'});for(const value of ['0','4611686018427387903',9007199254740994])assert.throws(()=>domain.assertGeneration(value));});
 it('unselected registry retains existing unknown-roster lookup behavior',async()=>{
  const fixture=require('./fixtures/operation-window-runtime-protocol'),rule=require('../lib/tenant-registry/rules');
  const f=fixture({lockRule:'tenant-id-sha256-v1',key:rule.lockKey(C)});
  try {
   await f.window.run(C,()=>{});
   const admissions=f.log.filter(([sql])=>sql.includes('/* operation-window-snapshot */'));
   assert.deepEqual(admissions.map(([,values])=>values),[[C,rule.lockKey(C)]]);
  } finally {await f.window.close();}
 });

});
