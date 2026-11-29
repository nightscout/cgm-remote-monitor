'use strict';
// Evaluator work-state constants the native selection names (native-selection.js)
// and the lifecycle stamp its recommission bootstrap writes. The fixed intake
// profile that once lived here went with the pool topology (legacy-topology-retirement).
const CODEC='canonical-maintenance-active-plus2-v1',GENERATION_DOMAIN='positive-int8-complete-pair-max-4611686018427387902-v1';
const DOMAIN=require('../tenant-lifecycle/generation-domain').DOMAIN;
function lifecycleStamp(generation,phase){
 require('../tenant-lifecycle/generation-domain').assertGeneration(generation);
 if(!['suspended','active'].includes(phase))throw new TypeError('PGSTREAM_LIFECYCLE_SHAPE');
 return (2n*BigInt(generation)+(phase==='active'?2n:1n)).toString();
}
module.exports={lifecycleStamp,CODEC,GENERATION_DOMAIN,DOMAIN};
