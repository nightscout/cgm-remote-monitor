'use strict';
const assert=require('node:assert/strict');
const config=require('../lib/server/realtime/config');
const fixture=require('./fixtures/realtime-completed-config');
describe('maintained realtime completed-source product configuration',function(){
 it('requires registry and exact typed output source, and no retired discovery',function(){
  const {value,source}=fixture();const parsed=config.parse(value,source);
  assert.equal(parsed.completedOutput.consumer,'evaluator-test');
  assert.deepEqual(parsed.tenantIds,['registry:nightscout'],'registry cohort boot must name its tenant family');assert.equal(Object.isFrozen(parsed.tenantIds),true);
  for(const key of ['completedOutput','registry']){const bad=structuredClone(value);delete bad[key];assert.throws(()=>config.parse(bad,source),/REQUIRED/);}
  for(const extra of [{changeFeed:{}},{pageSize:1},{recoveryIntervalMs:1000},{settingsRefreshMs:1000},{socketOrderDomains:[]},{tenants:[]},{admissionFileEnv:'ADMISSION'}])assert.throws(()=>config.parse({...value,...extra},source),/REQUIRED/);
  assert.throws(()=>config.parse({...value,completedOutput:{consumer:'evaluator-test',extra:true}},source));
 });
 it('builds its boot configuration from the environment once; live tenant authority is supplied by registry and committed settings',function(){
  const {source}=fixture();
  const loaded=config.load({...source,NS_REALTIME_PG:source.RT_DB,NS_DISPLAY_PG:source.RT_SETTINGS_DB,TRUST_PROXY:'false'});
  assert.equal(loaded.readCurrent,null);assert.equal(loaded.readAll,null);assert.equal(loaded.completedOutput.consumer,'evaluator-compose-demo');
 });
});
