'use strict';
// Source protocol only.
// covers: lib/tenant-lifecycle/generation-domain.js
const assert=require('node:assert/strict');
const domain=require('../lib/tenant-lifecycle/generation-domain'),helper=require('./fixtures/lifecycle-domain-profile');
const C='33333333-3333-4333-8333-333333333333',DOMAIN=domain.DOMAIN;
describe('selected lifecycle generation domain source capability',function(){
 it('recognizes only a selection made by native-selection',()=>{const p=helper.profile();assert.equal(domain.recognize(p),p);assert.throws(()=>domain.recognize(JSON.parse(JSON.stringify(p))),{code:'LIFECYCLE_NATIVE_SELECTION_REQUIRED'});assert.throws(()=>domain.recognize(undefined),{code:'LIFECYCLE_NATIVE_SELECTION_REQUIRED'});});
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
