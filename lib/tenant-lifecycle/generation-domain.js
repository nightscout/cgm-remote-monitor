'use strict';
// Complete-pair generation domain of the lifecycle window (the baseline's
// tenant_lifecycle_complete_generation constraint holds the same maximum).
const DOMAIN=Object.freeze({minimum:'1',completeMaximum:'4611686018427387902'});
const fail=()=>Object.assign(new Error('LIFECYCLE_GENERATION_DOMAIN_UNSUPPORTED'),{code:'LIFECYCLE_GENERATION_DOMAIN_UNSUPPORTED'});
function recognize(value){return require('./native-selection').validate(value);}
function assertGeneration(generation,{next=false}={}){
 const {minimum,completeMaximum}=DOMAIN;
 if(typeof generation!=='string'||!/^[1-9][0-9]{0,18}$/.test(generation)||BigInt(generation)<BigInt(minimum)||BigInt(generation)+(next?1n:0n)>BigInt(completeMaximum))throw fail();
 return generation;
}
module.exports={DOMAIN,recognize,assertGeneration};
