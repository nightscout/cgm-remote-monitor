'use strict';
// The evaluator work-state constants the native selection names. The fixed
// intake profile went with the pool topology (legacy-topology-retirement).
const assert=require('node:assert/strict');
const profile=require('../lib/pgstream/intake-profile');
describe('evaluator work-state constants',()=>{
 it('keeps the codec and complete generation domain the native contract digest names',()=>{
  assert.equal(profile.CODEC,'canonical-maintenance-active-plus2-v1');
  assert.equal(profile.GENERATION_DOMAIN,'positive-int8-complete-pair-max-4611686018427387902-v1');
  assert.deepEqual(profile.DOMAIN,{minimum:'1',completeMaximum:'4611686018427387902'});
  assert.deepEqual(Object.keys(profile).sort(),['CODEC','DOMAIN','GENERATION_DOMAIN']);
 });
});
