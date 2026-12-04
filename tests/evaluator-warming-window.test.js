'use strict';
// A tenant moved onto a running evaluator while its history load is open
// (lane COHORT-MOVE-REFUSAL, C5(4) shake-out 2026-12-04): the load holds the
// tenant replacement lock exclusively for its one transaction
// (lib/tenant-archive/import.js), so the evaluator's operation window entry is
// refused with LIFECYCLE_WINDOW_SUSPENDED. While the tenant's startup is not
// complete that refusal is warming (TENANT_WARMING), as tenant-startup defers
// it; once the tenant is warm the same refusal, and any other refusal, stays
// EVALUATOR_WINDOW_REFUSED. Real runtime and operation window over the
// recording window protocol; synthetic clinical component.
const assert = require('node:assert/strict');
const fixture = require('./fixtures/operation-window-runtime-protocol');
const runtime = require('../lib/server/serve/evaluator-runtime');
const contexts = require('../lib/server/serve/evaluator-job-context');
const A = '11111111-1111-4111-8111-111111111111';

async function start ({ warm, isWarm = () => warm.value, activity, held }) {
  if (isWarm === null) isWarm = undefined;
  const options = held === false ? { held } : {}, f = fixture(options);
  await f.window.ready();
  const service = await runtime({ tenants: [A], operationWindow: f.window, jobContext: contexts.create('clinical'),
    recoveryIntervalMs: 60000, timeIntervalMs: 60000, schedule: () => 1, cancel () {}, setTimer: () => 1, clearTimer () {},
    readCurrent: async tenant => ({ tenant, identity: 'a'.repeat(64) }), isWarm, activity,
    create: async () => { warm.value = true; return { evaluate: async () => ({ checkpoint: 0, properties: {} }),
      evaluateTime: async () => ({ checkpoint: 0, properties: {} }), close () {} }; } });
  return { service, options, close: async () => { await service.close(); await f.window.close(); } };
}
const row = service => service.health([A]).tenants[0];

describe('evaluator: a tenant whose history load holds its window is warming', function () {
  it('a cold tenant refused by its held replacement lock reports TENANT_WARMING, then evaluates when the load commits', async () => {
    // The load's exclusive lock is held from before the runtime's boot acquisition.
    const warm = { value: false }, { service, options, close } = await start({ warm, held: false });
    try {
      await service.acquire(A);
      assert.equal(row(service).code, 'TENANT_WARMING');
      assert.equal(row(service).ready, false);
      assert(row(service).progress.failedCompletions >= 1);
      assert.equal(row(service).progress.failureReasons['startup-warming'], row(service).progress.failedCompletions);
      options.held = true; // the load committed
      await service.acquire(A);
      assert.equal(row(service).code, null);
      assert.equal(row(service).ready, true);
      assert.equal(row(service).progress.completedAcquisitions, 1);
    } finally { await close(); }
  });
  it('a warm tenant refused by the same lock still fails with EVALUATOR_WINDOW_REFUSED', async () => {
    const warm = { value: false }, { service, options, close } = await start({ warm });
    try {
      await service.acquire(A);
      assert.equal(row(service).code, null);
      options.held = false; // a lock taken after the tenant was warm (a restore)
      await service.acquire(A);
      assert.equal(row(service).code, 'EVALUATOR_WINDOW_REFUSED');
      assert.equal(row(service).progress.failureReasons['startup-warming'], 0);
    } finally { await close(); }
  });
  it('a cold tenant refused by anything but its held lock still fails with EVALUATOR_WINDOW_REFUSED', async () => {
    const warm = { value: false };
    const activity = { check: async () => { throw Object.assign(new Error('TRUSTED_ACTIVITY_NOT_CURRENT'), { code: 'TRUSTED_ACTIVITY_NOT_CURRENT' }); } };
    const { service, close } = await start({ warm, activity });
    try {
      await service.acquire(A);
      assert.equal(row(service).code, 'EVALUATOR_WINDOW_REFUSED');
    } finally { await close(); }
  });
  it('without a warm predicate (no tenant startup) the held lock stays EVALUATOR_WINDOW_REFUSED', async () => {
    const warm = { value: false }, { service, close } = await start({ warm, isWarm: null, held: false });
    try {
      await service.acquire(A);
      assert.equal(row(service).code, 'EVALUATOR_WINDOW_REFUSED');
    } finally { await close(); }
  });
});
