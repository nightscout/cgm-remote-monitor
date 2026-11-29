'use strict';
// Selected source capability only. This module never executes DDL or converts state.
// The native selection is the only lifecycle selection (legacy-topology-retirement).
// Complete-pair generation domain shared by every lifecycle selection.
const DOMAIN=Object.freeze({minimum:'1',completeMaximum:'4611686018427387902'});
const fail=()=>Object.assign(new Error('LIFECYCLE_GENERATION_DOMAIN_UNSUPPORTED'),{code:'LIFECYCLE_GENERATION_DOMAIN_UNSUPPORTED'});
function recognize(value){return require('./native-selection').validate(value);}
function bind(value,namespace){
 if(value===undefined)return undefined;
 const profile=recognize(value);
 if(profile.binding.lifecycleNamespace!==namespace)throw new TypeError('LIFECYCLE_SELECTION_BINDING');
 return profile;
}
function constraint(){return "CHECK ('"+DOMAIN.completeMaximum+"'::bigint >= generation)";}
function catalogue(profile){
 if(!profile)throw new TypeError('LIFECYCLE_SELECTION_REQUIRED');
 return require('./native-selection').catalogue(recognize(profile));
}
function assertGeneration(generation,{next=false}={}){
 const {minimum,completeMaximum}=DOMAIN;
 if(typeof generation!=='string'||!/^[1-9][0-9]{0,18}$/.test(generation)||BigInt(generation)<BigInt(minimum)||BigInt(generation)+(next?1n:0n)>BigInt(completeMaximum))throw fail();
 return generation;
}
module.exports={DOMAIN,recognize,bind,constraint,catalogue,assertGeneration};
