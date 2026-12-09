'use strict';
// Fixed slice ownership. Changing K requires a process restart; there is no
// membership service, expiry lease or implicit takeover.
const {createHash}=require('node:crypto');
const {version}=require('./work-state');
const {SCHEMA}=require('../migrations/postgres-check');
const slice=require('../pool-membership/slice');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Decision statefulset-ordinal-scaling: an evaluator's ordinal is the trailing
// number of its hostname (StatefulSet Pod evaluator-3, or Compose hostname
// evaluator-3), or of a per-K set (evaluator-k3-0, one apply per K change),
// and K is NS_EVALUATOR_SLICES. K unset or 1 is the unsliced
// single evaluator. An ordinal at or above K is not refused: it owns no tenant.
const HOST=/^([a-z][a-z0-9-]{0,40}?)-(0|[1-9][0-9]{0,3})$/;
function hostAssignment(source,hostname=require('node:os').hostname()) {
 const refuse=()=>{throw new TypeError('EVALUATOR_PROCESS_ASSIGNMENT_CONFIG');};
 const raw=source.NS_EVALUATOR_SLICES;
 if(raw===undefined||raw==='1')return undefined;
 if(typeof raw!=='string'||!/^[1-9][0-9]{0,3}$/.test(raw))refuse();
 const count=Number(raw),host=HOST.exec(String(hostname).toLowerCase());
 if(!host)refuse();
 const ordinal=Number(host[2]);
 try{slice.shape(count,0);slice.idle(count,ordinal);}catch{refuse();}
 return Object.freeze({count,ordinal});
}
// One physical held resource per slice, independent of its current registry
// roster. Live registry admission filters the same immutable hash assignment.
function staticAssignment(value,{consumer}) {
 if(!value||Object.keys(value).sort().join(',')!=='currentGeneration,roster,slice'||typeof value.currentGeneration!=='function'||typeof value.roster!=='function')throw new TypeError('EVALUATOR_STATIC_ASSIGNMENT_CONFIG');
 const shape=require('../realtime-ownership').parse(value.slice),currentGeneration=value.currentGeneration,owns=slice.predicate(shape.count,shape.ordinal);
 const prefix=createHash('sha256').update(JSON.stringify(['evaluator-static-owner-v1',SCHEMA,consumer])).digest().readUInt32BE(0);
 // The marker packs the rule and K beside the ordinal (slice.layout).
 const packed=slice.layout(shape.count)*slice.MAX_MEMBERS+shape.ordinal;
 const key=BigInt.asIntN(64,(BigInt(prefix)<<32n)|BigInt(packed)).toString();
 const identity=createHash('sha256').update(JSON.stringify([SCHEMA,consumer,slice.RULE,shape])).digest('hex');
 function tenant(id){if(!UUID.test(id)||!owns(id))throw new Error('EVALUATOR_ASSIGNMENT_FOREIGN_TENANT');}
 function roster(){const ids=[...value.roster()];if(new Set(ids).size!==ids.length)throw new Error('EVALUATOR_STATIC_ROSTER_REFUSED');ids.forEach(tenant);return ids.sort();}
 async function open(connection,owner){
  if(typeof owner.withTenantTransaction!=='function')throw new Error('EVALUATOR_ASSIGNMENT_OWNER_BOUNDARY');
  // The owner key is held before observation. Simultaneous differing K either
  // both refuse, or the later admission sees the existing layout and refuses.
  const markers=(await connection.readOnly("SELECT objid::text AS marker FROM pg_locks WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND classid=$1::oid AND objsubid=1 AND granted",[String(prefix)])).rows;
  // A different K or a different rule (an older modulo process decodes as rule 0) refuses.
  if(!markers.length||markers.some(row=>!slice.sameLayout(Math.floor(Number(row.marker)/slice.MAX_MEMBERS),shape.count)))throw Object.assign(new Error('EVALUATOR_MIXED_LAYOUT_REFUSED'),{code:'EVALUATOR_MIXED_LAYOUT_REFUSED'});
  function assert(id,restore){tenant(id);if(!owner.available)throw new Error('EVALUATOR_OWNER_UNAVAILABLE');const generation=version(currentGeneration(id));if(generation==='0'||restore===null||version(restore)!==generation)throw new Error('EVALUATOR_ASSIGNMENT_RESTORE_REFUSED');return generation;}
  // Completion is executed by owner.withTenantTransaction on the original
  // physical backend. Losing it fails the entered transaction and COMMIT;
  // generation checks do not substitute for that process owner boundary.
  return Object.freeze({async start(id,restore){return {tenant:id,generation:assert(id,restore)};},async finish(context){assert(context.tenant,context.generation);}});
 }
 return Object.freeze({slice:shape,key,identity,get tenants(){return Object.freeze(roster());},tenant,check(row){tenant(row.tenant);return row;},
  // The slice range with its bounds as parameters after the statement's own.
  filter(values){const range=slice.sqlRange(shape.count,shape.ordinal,'tenant_id',values.length+1);return {sql:' AND '+range.sql,values:[...values,...range.values]};},open});
}
// One topology (R3, 2026-11-30): a configured hash slice. The static slice
// holds one advisory key per slice, so its roster has no count ceiling. The
// explicit tenant-list arm (one advisory lock per tenant) served only the
// retired fixed-roster option and is removed with it (C7(5)).
function configure(value,{consumer}){
 if(!value||!Object.hasOwn(value,'slice'))throw new TypeError('EVALUATOR_ASSIGNED_WORKER_CONFIG');
 return staticAssignment(value,{consumer});
}
module.exports={configure,hostAssignment};
