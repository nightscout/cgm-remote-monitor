'use strict';
const assert = require('node:assert/strict');
const scope = require('../lib/storage/tenant-scope');
const A='11111111-1111-4111-8111-111111111111';
const settle=()=>new Promise(resolve=>setImmediate(resolve));
// The stored-frame delivery read this file covered is retired (C2(5): realtime
// builds the frame from its own window, lib/server/realtime/window-read.js).
describe('explicit post-bootstrap operational verification', function () {
  it('verifies once at startup, stays quiet after boot, and coalesces explicit recovery', async function () {
    let verifies=0, schedules=0, release;
    const reader={verify:async()=>{verifies++;if(release)await release.promise;}};
    const lifecycle=await require('../lib/trusted-worker/lifecycle')(reader,{
      schedule:()=>{schedules++;return 1;},cancel(){}
    });
    try {
      assert.equal(verifies,1,'STARTUP_MUST_VERIFY_ONCE');
      await settle();await settle();
      assert.equal(schedules,0,'POST_BOOT_MUST_NOT_ARM_PERIODIC_REFRESH');
      assert.equal(verifies,1,'INITIAL_MODEL_BOOT_MUST_NOT_REPEAT');
      let done;release={promise:new Promise(resolve=>{done=resolve;})};
      const first=lifecycle.verify(),second=lifecycle.verify();
      assert.equal(first,second,'CONCURRENT_RECOVERY_MUST_COALESCE');
      assert.equal(verifies,2,'ADDRESSED_RECOVERY_MUST_VERIFY');
      done();await first;release=null;
      await lifecycle.verify();assert.equal(verifies,3,'LATER_EXPLICIT_RECOVERY_MUST_VERIFY');
      assert.equal(schedules,0,'RECOVERY_MUST_NOT_ARM_PERIODIC_REFRESH');
    } finally {await lifecycle.close();}
    await assert.rejects(lifecycle.verify(),/lifecycle closed/);
  });
});

// Source protocol only: actual window, notification store and readiness; SQL
// ports below simulate catalogues and do not establish native PostgreSQL proof.
describe('trusted consumer operational catalogue admission', function () {
  for (const operation of ['ready','consume']) it('awaits async admission before '+operation+' body and COMMIT', async function () {
    const previous=scope.getTenancyMode();scope.setTenancyMode('multi');
    const refusal=new Error('ASYNC_OPERATIONAL_ADMISSION_REFUSED');
    let commits=0,rollbacks=0,queries=0,bodies=0;
    const connection={async transaction(fn){try{const value=await fn();commits++;return value;}catch(error){rollbacks++;throw error;}},
      async query(){queries++;throw new Error('PRODUCER_SQL_BEFORE_ADMISSION');}};
    const reject=async()=>{await Promise.resolve();throw refusal;};
    // Observe the returned promise too, so the old unawaited implementation's
    // RED is the transaction assertion rather than an unhandled rejection.
    const assertOperational=()=>{const pending=reject();pending.catch(()=>{});return pending;};
    const store=require('../lib/tenant-notifications/postgres')({connection,namespace:'notification_test',maxRows:10,maxBytes:100000,assertOperational});
    try {
      await scope.withTenant(A,()=>assert.rejects(operation==='ready'?store.ready(A):store.consume({tenant:A,consumer:'test',at:1,transform:()=>{bodies++;throw new Error('PRODUCER_BODY_BEFORE_ADMISSION');}}),error=>error===refusal,'ASYNC_GUARD_MUST_REFUSE_BEFORE_TRANSACTION_BODY'));
      assert.equal(queries,0);assert.equal(bodies,0);assert.equal(commits,0);assert.equal(rollbacks,1);
    } finally {scope.setTenancyMode(previous);}
  });

});
