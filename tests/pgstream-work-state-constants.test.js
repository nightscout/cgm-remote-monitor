'use strict';
// The evaluator work-state constants the native selection names.
const assert=require('node:assert/strict');
const constants=require('../lib/pgstream/work-state-constants');
describe('evaluator work-state constants',()=>{
 it('keeps the codec and complete generation domain the native contract digest names',()=>{
  assert.equal(constants.CODEC,'canonical-maintenance-active-plus2-v1');
  assert.equal(constants.GENERATION_DOMAIN,'positive-int8-complete-pair-max-4611686018427387902-v1');
  assert.deepEqual(constants.DOMAIN,{minimum:'1',completeMaximum:'4611686018427387902'});
  assert.deepEqual(Object.keys(constants).sort(),['CODEC','DOMAIN','GENERATION_DOMAIN']);
 });
});
