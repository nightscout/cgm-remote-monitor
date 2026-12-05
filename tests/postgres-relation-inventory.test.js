'use strict';
// Retired pulse tables are unknown relations. The former `infrastructure` declaration argument
// was removed with the legacy topology (legacy-topology-retirement, lane PT 60ad1c31a), so its
// rejection case is deleted.
const assert=require('node:assert/strict');
const actual=require('../lib/storage/postgres-relation-inventory').assertRelationInventory;
const fail=(code,detail)=>Object.assign(new Error(code),{code,detail});
function fixture(extra=false){return {query:async()=>({rows:['schema_migrations','tenant_write_clock',...(extra?['retired_pulse']:[])].map(name=>({name,kind:'r',partition:false,inherited:false}))})};}
const options={namespace:'synthetic_clock',tables:['tenant_write_clock'],fail};
describe('strict source-owned relation inventory after pulse retirement',function(){
 it('admits the tenant clock catalogue and refuses every unselected sibling',async()=>{
  await actual(fixture(),options);
  await assert.rejects(actual(fixture(true),options),{code:'UNADMITTED',detail:'retired_pulse'});
 });
});
