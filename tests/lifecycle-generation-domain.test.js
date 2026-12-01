'use strict';
// Source/catalogue protocol only. Native CHECK/deparser/atomic DDL remain unmeasured.
// covers: lib/tenant-lifecycle/generation-domain.js
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),Module=require('node:module');
const domain=require('../lib/tenant-lifecycle/generation-domain'),readiness=require('../lib/tenant-lifecycle/operation-window-readiness'),legacy=require('../lib/tenant-lifecycle/postgres-candidate.json'),protocol=require('./fixtures/operation-window-admission-protocol'),helper=require('./fixtures/lifecycle-domain-profile');
const bad='LIFECYCLE_WINDOW_SCHEMA_UNSAFE',C='33333333-3333-4333-8333-333333333333',DOMAIN=domain.DOMAIN;
function client(selected,mutate){const respond=protocol(helper.metadata(selected,mutate));return{query:async(sql,values)=>respond(sql,values)};}
function compile(file,change){const source=fs.readFileSync(file,'utf8'),m=new Module(file,module);m.filename=file;m.paths=Module._nodeModulePaths(path.dirname(file));m._compile(change(source),file);return m.exports;}
describe('selected lifecycle generation domain source capability',function(){
 it('keeps exact original migrations and appends the recommission link, one source-known validated CHECK and the restore-authority revocation policies',()=>{const selected=domain.catalogue(helper.profile());assert.deepEqual(selected.migrations.slice(0,legacy.migrations.length),legacy.migrations);assert.equal(selected.migrations.length,legacy.migrations.length+3);assert.equal(selected.migrations.at(-1).name,require('../lib/tenant-lifecycle/restore-authority').NAME);assert.equal(domain.constraint(),"CHECK ('4611686018427387902'::bigint >= generation)");const tail=selected.migrations.at(-2);assert.deepEqual(tail.up,["ALTER TABLE tenant_lifecycle_windows ADD CONSTRAINT tenant_lifecycle_complete_generation "+domain.constraint()]);require('../lib/migrations/catalogue').validateCatalogue(selected);assert.throws(()=>domain.catalogue(),/LIFECYCLE_SELECTION_REQUIRED/);assert.throws(()=>domain.catalogue(JSON.parse(JSON.stringify(helper.profile()))),{code:'LIFECYCLE_NATIVE_SELECTION_REQUIRED'});});
 it('accepts selected exact catalogue while preserving the original unselected exact shape',async()=>{await readiness.admit(client(), 'synthetic_window');await readiness.admit(client(helper.profile()),'synthetic_window',{selection:helper.profile()});await assert.rejects(readiness.admit(client(helper.profile()),'synthetic_window'),{code:bad});await assert.rejects(readiness.admit(client(),'synthetic_window',{selection:helper.profile()}),{code:bad});});
 for(const [name,change] of [
  ['missing',row=>row.constraints.pop()],['wrong bound',row=>row.constraints.at(-1).definition="CHECK ('4611686018427387903'::bigint >= generation)"],['unvalidated',row=>row.constraints.at(-1).valid=false],['deferrable',row=>row.constraints.at(-1).deferrable=true],['extra',row=>row.constraints.push({definition:'CHECK (generation > 1)',valid:true,deferrable:false})],['custom trigger',row=>row.triggers=true],['weakened policy',row=>row.policies.pop()]
 ])it('refuses selected '+name+' then accepts exact restoration',async()=>{const p=helper.profile();await assert.rejects(readiness.admit(client(p,(kind,rows)=>{if(kind==='tenant_lifecycle_windows')change(rows[0]);}),'synthetic_window',{selection:p}),{code:bad});await readiness.admit(client(p),'synthetic_window',{selection:p});});
 it('rejects a selected ledger drift and a selection bound to another control namespace',async()=>{const p=helper.profile();await assert.rejects(readiness.admit(client(p,(kind,rows)=>{if(kind==='ledger')rows.at(-1).checksum='0'.repeat(64);}),'synthetic_window',{selection:p}),{code:bad});assert.throws(()=>domain.bind(p,'different_window'),/LIFECYCLE_SELECTION_BINDING/);assert.throws(()=>domain.bind(JSON.parse(JSON.stringify(p)),'synthetic_window'),{code:'LIFECYCLE_NATIVE_SELECTION_REQUIRED'});assert.equal(domain.bind(p,'synthetic_window'),p);});
 it('preserves exact int8 bounds and separates active max from next-suspension headroom',()=>{assert.equal(domain.assertGeneration('9007199254740994'),'9007199254740994');assert.equal(domain.assertGeneration(DOMAIN.completeMaximum),DOMAIN.completeMaximum);assert.throws(()=>domain.assertGeneration(DOMAIN.completeMaximum,{next:true}),{code:'LIFECYCLE_GENERATION_DOMAIN_UNSUPPORTED'});for(const value of ['0','4611686018427387903',9007199254740994])assert.throws(()=>domain.assertGeneration(value));});
 it('bounded bigint parser support fails red when removed and still rejects changed literal bounds',()=>{const file=require.resolve('../lib/tenant-lifecycle/catalogue-structure'),current=require(file),broken=compile(file,s=>{assert(s.includes("'oid','bigint'"));return s.replace("'oid','bigint'","'oid'");}),expected=domain.constraint();assert.throws(()=>broken(expected,'synthetic_window'),{code:bad});assert.equal(typeof current(expected,'synthetic_window'),'string');assert.notEqual(current(expected,'synthetic_window'),current(expected.replace('7902','7903'),'synthetic_window'));});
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
