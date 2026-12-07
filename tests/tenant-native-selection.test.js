'use strict';
const assert=require('node:assert/strict');
const selected=require('../lib/tenant-lifecycle/native-selection');
// The selection names no database identity (decision stream-source-identity-in-data).
const options=()=>({consumer:'evaluator-native-proof'});
describe('private native lifecycle source selection',()=>{
  it('owns an immutable bounded deployment declaration and refuses a serialized or missing capability',()=>{
    const value=options(),selection=selected.create(value);value.consumer='evaluator-changed';
    assert.equal(selection.binding.consumer,'evaluator-native-proof');assert(Object.isFrozen(selection.binding));
    assert.throws(()=>selected.validate(JSON.parse(JSON.stringify(selection))),{code:'LIFECYCLE_NATIVE_SELECTION_REQUIRED'});
    assert.throws(()=>selected.validate(),{code:'LIFECYCLE_NATIVE_SELECTION_REQUIRED'});
    for(const extra of [{generation:'native-v1'},{source:{system_id:'42',timeline:1,database:'native_test',slot:'native_slot'}}])
      assert.throws(()=>selected.create({...options(),...extra}),{code:'LIFECYCLE_NATIVE_SELECTION_INVALID'},'a database identity is refused');
  });
  it('owns notification route bounds and refuses malformed or duplicate consumers',()=>{
    const selection=selected.create(options()),input=[{consumer:'native-route'}],rows=selected.notificationBindings(input,selection);
    input[0].consumer='foreign';assert.equal(rows[0].consumer,'native-route');
    assert.throws(()=>selected.notificationBindings([{consumer:'route',extra:true}],selection),{code:'LIFECYCLE_NATIVE_SELECTION_INVALID'});
    assert.throws(()=>selected.notificationBindings([{consumer:'one'},{consumer:'one'}],selection),{code:'LIFECYCLE_NATIVE_SELECTION_INVALID'});
  });
  it('is built by the operation lease from the environment',()=>{
    const config=require('../lib/server/serve/operation-cohort-config');
    const value=config.load({NS_LIFETIME_PG:'postgres://synthetic:synthetic@127.0.0.1/synthetic'});
    // The native selection has its own key (legacy-topology-retirement retired intakeProfile).
    assert.equal(selected.isNative(value.nativeSelection),true);
    assert.equal(Object.hasOwn(value,'intakeProfile'),false,'NATIVE_SELECTION_NOT_UNDER_INTAKE_PROFILE');
    assert.deepEqual({...value.nativeSelection.binding},{consumer:'evaluator-compose-demo'});
    const scope=require('../lib/tenant-lifecycle/generation-scope'),pool={connect:async()=>{throw new Error('unused');}},locks=[{tenant:'11111111-1111-4111-8111-111111111111',key:'17'}];
    assert.throws(()=>scope.create({locks,pool,nativeSelection:{...value.nativeSelection}}),/LIFECYCLE_NATIVE_SELECTION_KEY_REQUIRED/);
    const window=scope.create({locks,pool,nativeSelection:value.nativeSelection});
    assert.equal(window.intakeProfileDigest,undefined);
  });

});
