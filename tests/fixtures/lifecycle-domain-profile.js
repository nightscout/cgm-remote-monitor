'use strict';
// The native lifecycle selection for catalogue-protocol unit tests (the fixed
// intake profile went with the pool topology, legacy-topology-retirement).
const native=require('../../lib/tenant-lifecycle/native-selection'),domain=require('../../lib/tenant-lifecycle/generation-domain');
const legacy=require('../../lib/tenant-lifecycle/postgres-candidate.json');
const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222';
function profile(options={}){return native.create({namespace:'synthetic_work',lifecycleNamespace:'synthetic_window',consumer:'evaluator-domain',...options});}
// Catalogue protocol model only: native deparser, locks and CHECK enforcement unmeasured.
// Selected: migration 0013's revocation policies (restore-authority.js, C6(5)) replace the candidate's.
const{policiesFor}=require('../../lib/tenant-lifecycle/operation-window-readiness');
const REVOCABLE=['tenant_lifecycle_windows','tenant_lifecycle_restore_resume','tenant_lifecycle_operation_clearance'];
function metadata(selected,mutate=()=>{}){return(kind,rows,...rest)=>{if(selected){if(REVOCABLE.includes(kind))rows[0].policies=policiesFor(kind,true).map(p=>({...p,roles:[0],permissive:true}));if(kind==='tenant_lifecycle_windows')rows[0].constraints.push({definition:domain.constraint(),valid:true,deferrable:false});if(kind==='ledger')rows.push(...domain.catalogue(selected).migrations.slice(legacy.migrations.length).map(({name,checksum})=>({name,checksum})));}mutate(kind,rows,...rest);};}
module.exports={profile,metadata,A,B};
