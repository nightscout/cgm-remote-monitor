'use strict';
// The native lifecycle selection for catalogue-protocol unit tests (the fixed
// intake profile went with the pool topology, legacy-topology-retirement).
const native=require('../../lib/tenant-lifecycle/native-selection');
const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222';
function profile(options={}){return native.create({namespace:'synthetic_work',lifecycleNamespace:'synthetic_window',consumer:'evaluator-domain',...options});}
module.exports={profile,A,B};
