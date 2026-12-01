'use strict';

// Restart priming (C5(6) as amended 2026-12-01, A): a restarted realtime
// process reports ready only once it has read its slice's tenants, or at a
// constant bound; liveness does not wait; a primed tenant nobody watches is
// released by the existing prune (C2(7)).
const assert = require('node:assert/strict');
const runtimeFactory = require('../lib/server/realtime/runtime');
const A = '77777777-7777-4777-8777-00000000000a', B = '77777777-7777-4777-8777-00000000000b', C = '77777777-7777-4777-8777-00000000000c';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until (predicate, ms = 2000) { const end = Date.now() + ms; while (!predicate() && Date.now() < end) await sleep(5); return predicate(); }
async function lab ({ list = [A, B, C], gate = new Map(), watched = new Set(), ...options } = {}) {
  const state = { reads: [], logs: [], bound: null, watched };
  const runtime = await runtimeFactory({ levelMs: 60000, flushMs: 5, concurrency: 2, debounceMs: 0, debounceMaxMs: 0,
    readCurrent: async tenant => ({ tenant, identity: 'same' }),
    watched: () => [...state.watched], isWatched: tenant => state.watched.has(tenant),
    readRevisions: async tenants => new Map(tenants.map(tenant => [tenant, { eligible: true, clock: '1' }])),
    create: current => ({ async acquire () {
      state.reads.push(current.tenant);
      if (gate.has(current.tenant)) await gate.get(current.tenant);
      return { tenant: current.tenant, checkpoint: '1', clock: '1', frame: {} };
    } }),
    fanout: async () => {},
    prime: typeof list === 'function' ? list : async () => list,
    log: line => state.logs.push(line), random: () => 0,
    // The priming bound is driven by hand; every other timer is real.
    setTimer: (fn, ms) => {
      if (ms === runtimeFactory.PRIME_BOUND_MS) { state.bound = fn; return { fake: true, unref () {} }; }
      return setTimeout(fn, ms);
    },
    clearTimer: timer => { if (!timer?.fake) clearTimeout(timer); },
    ...options });
  return { state, runtime };
}
function deferred () { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; }

describe('realtime restart priming (C5(6) A)', function () {
  it('RP_NOT_READY_UNTIL_PRIMED: not ready while a listed tenant is loading, live throughout, ready once every listed tenant is read', async function () {
    const slow = deferred();
    const { state, runtime } = await lab({ gate: new Map([[C, slow.promise]]) });
    try {
      await until(() => runtime.probe().priming.settled === 2);
      let probe = runtime.probe();
      assert.equal(probe.live, true, 'liveness does not wait for priming');
      assert.equal(probe.ready, false, 'not ready while C is loading');
      assert.equal(probe.readiness, 'priming');
      assert.deepEqual(probe.priming, { total: 3, settled: 2, failed: 0 });
      assert.equal(runtime.warm(A), true, 'A holds a current frame');
      assert.equal(runtime.warm(C), false);
      slow.release(); await until(() => runtime.probe().ready);
      probe = runtime.probe();
      assert.equal(probe.ready, true); assert.equal(probe.readiness, 'serve');
      assert.deepEqual([...state.reads].sort(), [A, B, C].sort(), 'each listed tenant read once');
      assert.equal(state.logs.length, 1); assert.match(state.logs[0], /primed 3 of 3 tenants \(0 failed\)/);
    } finally { await runtime.close(); }
  });
  it('RP_READY_AT_BOUND: at the constant bound the process reports ready anyway and logs how many tenants are still loading', async function () {
    const hung = deferred();
    const { state, runtime } = await lab({ gate: new Map([[B, hung.promise], [C, hung.promise]]) });
    try {
      await until(() => runtime.probe().priming.settled === 1);
      assert.equal(runtime.probe().ready, false);
      assert.equal(typeof state.bound, 'function', 'the bound is armed');
      state.bound();
      assert.equal(runtime.probe().ready, true, 'ready at the bound');
      assert.equal(state.logs.length, 1);
      assert.ok(state.logs[0].includes('bound of ' + runtimeFactory.PRIME_BOUND_MS + ' ms reached: 2 of 3 tenants still loading'), state.logs[0]);
      hung.release(); await sleep(20);
      assert.equal(state.logs.length, 1, 'the later completion does not log again');
      assert.equal(runtime.probe().ready, true);
    } finally { hung.release(); await runtime.close(); }
  });
  it('RP_FAILED_READ_SETTLES: a tenant whose read fails does not hold readiness, and is counted', async function () {
    const { state, runtime } = await lab({ readCurrent: async tenant => { if (tenant === B) throw new Error('synthetic'); return { tenant, identity: 'same' }; } });
    try {
      assert.equal(await until(() => runtime.probe().ready), true);
      assert.deepEqual(runtime.probe().priming, { total: 3, settled: 3, failed: 1 });
      assert.match(state.logs[0], /primed 2 of 3 tenants \(1 failed\)/);
    } finally { await runtime.close(); }
  });
  it('RP_LIST_UNAVAILABLE: a tenant list that cannot be read reports ready (as before priming) and logs it', async function () {
    const { state, runtime } = await lab({ list: async () => { throw Object.assign(new Error('x'), { code: 'TENANT_REGISTRY_UNAVAILABLE' }); } });
    try {
      assert.equal(await until(() => runtime.probe().ready), true);
      assert.match(state.logs[0], /list unavailable \(TENANT_REGISTRY_UNAVAILABLE\)/);
    } finally { await runtime.close(); }
  });
  it('RP_RELEASED: a primed tenant with no socket is released by the existing prune; a watched one is kept', async function () {
    const { state, runtime } = await lab({ list: [A, C], watched: new Set() });
    try {
      assert.equal(await until(() => runtime.probe().ready), true);
      assert.equal(runtime.has(A), true); assert.equal(runtime.has(C), true);
      state.watched.add(A); // a socket for A arrives; nobody watches C
      for (let pass = 0; pass < runtimeFactory.PRUNE_PASSES * 2; pass++) await runtime.tick();
      assert.equal(runtime.has(C), false, 'C released after two prune rounds without a socket');
      assert.equal(runtime.has(A), true, 'A is watched and kept');
    } finally { await runtime.close(); }
  });
  it('RP_NO_PRIME: without a list the process is ready at once (roles and tests that pass none)', async function () {
    const { runtime } = await lab({ prime: undefined });
    try { assert.equal(runtime.probe().ready, true); assert.equal(runtime.probe().readiness, 'serve'); } finally { await runtime.close(); }
  });
});
