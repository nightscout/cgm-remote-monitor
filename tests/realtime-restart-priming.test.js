'use strict';

// Restart priming (C5(6); design RT-PRIME-WATCHED 2026-12-03): a restarted
// realtime process reads only the tenants whose sockets reconnect, and reports
// ready once each holds a settled first read and the settle window has passed
// since its socket server attached, or at a constant bound; liveness does not
// wait; a tenant without a socket is never read (C2(7)).
const assert = require('node:assert/strict');
const runtimeFactory = require('../lib/server/realtime/runtime');
const A = '77777777-7777-4777-8777-00000000000a', B = '77777777-7777-4777-8777-00000000000b', C = '77777777-7777-4777-8777-00000000000c';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until (predicate, ms = 2000) { const end = Date.now() + ms; while (!predicate() && Date.now() < end) await sleep(5); return predicate(); }
async function lab ({ gate = new Map(), watched = new Set(), ...options } = {}) {
  const state = { reads: [], logs: [], bound: null, settle: null, skew: 0, watched };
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
    primeWatched: true,
    log: line => state.logs.push(line), random: () => 0,
    // The priming bound and the settle window are driven by hand (the clock
    // moves with the window); every other timer is real.
    now: () => Date.now() + state.skew,
    setTimer: (fn, ms) => {
      if (ms === runtimeFactory.PRIME_BOUND_MS) { state.bound = fn; return { fake: true, unref () {} }; }
      if (ms === runtimeFactory.PRIME_SETTLE_MS) { state.settle = fn; return { fake: true, unref () {} }; }
      return setTimeout(fn, ms);
    },
    clearTimer: timer => { if (!timer?.fake) clearTimeout(timer); },
    ...options });
  // The settle window passes.
  state.pass = () => { state.skew += runtimeFactory.PRIME_SETTLE_MS; state.settle(); };
  return { state, runtime };
}
function deferred () { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; }

describe('realtime restart priming (C5(6), watched tenants only)', function () {
  it('RP_NOT_READY_UNTIL_PRIMED: not ready while a watched tenant is loading or the settle window is open, live throughout, ready once both hold', async function () {
    const slow = deferred();
    const { state, runtime } = await lab({ gate: new Map([[C, slow.promise]]), watched: new Set([A, C]) });
    try {
      runtime.listening(); runtime.wake([A, C]); // the reconnects' authorizations
      await until(() => runtime.probe().priming.settled === 1);
      let probe = runtime.probe();
      assert.equal(probe.live, true, 'liveness does not wait for priming');
      assert.equal(probe.ready, false, 'not ready while C is loading');
      assert.equal(probe.readiness, 'priming');
      assert.equal(runtime.warm(A), true, 'A holds a current frame');
      assert.equal(runtime.warm(C), false);
      slow.release(); await until(() => runtime.probe().priming.settled === 2); await sleep(10);
      assert.equal(runtime.probe().ready, false, 'every watched tenant settled, but the settle window is still open');
      state.pass();
      probe = runtime.probe();
      assert.equal(probe.ready, true); assert.equal(probe.readiness, 'serve');
      assert.deepEqual(probe.priming, { total: 2, settled: 2, failed: 0 });
      assert.deepEqual([...state.reads].sort(), [A, C].sort(), 'each watched tenant read once');
      assert.equal(state.logs.length, 1); assert.match(state.logs[0], /primed 2 watched tenants \(0 failed\)/);
    } finally { slow.release(); await runtime.close(); }
  });
  it('RP_READY_AT_BOUND: at the constant bound the process reports ready anyway and logs how many watched tenants are still loading', async function () {
    const hung = deferred();
    const { state, runtime } = await lab({ gate: new Map([[B, hung.promise], [C, hung.promise]]), watched: new Set([A, B, C]) });
    try {
      runtime.listening(); runtime.wake([A, B, C]);
      await until(() => runtime.probe().priming.settled === 1);
      state.pass();
      assert.equal(runtime.probe().ready, false);
      assert.equal(typeof state.bound, 'function', 'the bound is armed');
      state.bound();
      assert.equal(runtime.probe().ready, true, 'ready at the bound');
      assert.equal(state.logs.length, 1);
      assert.ok(state.logs[0].includes('bound of ' + runtimeFactory.PRIME_BOUND_MS + ' ms reached: 2 of 3 watched tenants still loading'), state.logs[0]);
      hung.release(); await sleep(20);
      assert.equal(state.logs.length, 1, 'the later completion does not log again');
      assert.equal(runtime.probe().ready, true);
    } finally { hung.release(); await runtime.close(); }
  });
  it('RP_FAILED_READ_SETTLES: a watched tenant whose read fails does not hold readiness, and is counted', async function () {
    const { state, runtime } = await lab({ watched: new Set([A, B, C]),
      readCurrent: async tenant => { if (tenant === B) throw new Error('synthetic'); return { tenant, identity: 'same' }; } });
    try {
      runtime.listening(); runtime.wake([A, B, C]);
      await until(() => runtime.probe().priming.settled === 3);
      state.pass();
      assert.equal(runtime.probe().ready, true);
      assert.deepEqual(runtime.probe().priming, { total: 3, settled: 3, failed: 1 });
      assert.match(state.logs[0], /primed 3 watched tenants \(1 failed\)/);
    } finally { await runtime.close(); }
  });
  it('RP_SETTLE: with no socket the process is not ready before the settle window has passed since listening(), ready after it, with no read', async function () {
    const { state, runtime } = await lab();
    try {
      await sleep(20);
      assert.equal(runtime.probe().ready, false, 'not ready before the socket server attaches');
      runtime.listening(); await sleep(20);
      assert.equal(runtime.probe().ready, false, 'not ready inside the settle window');
      state.pass();
      assert.equal(runtime.probe().ready, true, 'ready once the window has passed');
      assert.deepEqual(state.reads, [], 'no tenant read');
      assert.match(state.logs[0], /primed 0 watched tenants \(0 failed\)/);
    } finally { await runtime.close(); }
  });
  it('RP_WATCHED_ONLY: of three owned tenants only the watched one is read, and ready follows it', async function () {
    // A, B and C are owned registry tenants; only A has a socket, which
    // reconnects once the socket server listens. B and C get writer hints.
    const slow = deferred();
    const { state, runtime } = await lab({ gate: new Map([[A, slow.promise]]) });
    try {
      runtime.listening(); state.watched.add(A);
      runtime.wake([A]); runtime.wake([B, C]); // A as authorization does; B and C as clock-changed hints
      await until(() => state.reads.length === 1);
      state.pass();
      assert.equal(runtime.probe().ready, false, 'not ready while A loads');
      slow.release();
      assert.equal(await until(() => runtime.probe().ready), true, 'ready once A has settled');
      await runtime.tick();
      assert.deepEqual(state.reads, [A], 'RP_WATCHED_ONLY: only the watched tenant is read');
      assert.equal(runtime.has(B), false, 'B never held'); assert.equal(runtime.has(C), false, 'C never held');
      assert.deepEqual(runtime.probe().priming, { total: 1, settled: 1, failed: 0 });
    } finally { slow.release(); await runtime.close(); }
  });
  it('RP_RELEASED: a tenant whose sockets left is released by the existing prune; a watched one is kept', async function () {
    const { state, runtime } = await lab({ watched: new Set([A, C]), primeWatched: false });
    try {
      runtime.wake([A, C]);
      await until(() => runtime.has(A) && runtime.has(C) && runtime.warm(A) && runtime.warm(C));
      state.watched.delete(C); // C's sockets leave
      for (let pass = 0; pass < runtimeFactory.PRUNE_PASSES * 2; pass++) await runtime.tick();
      assert.equal(runtime.has(C), false, 'C released after two prune rounds without a socket');
      assert.equal(runtime.has(A), true, 'A is watched and kept');
    } finally { await runtime.close(); }
  });
  it('RP_NO_PRIME: without primeWatched the process is ready at once (roles and tests that pass none)', async function () {
    const { runtime } = await lab({ primeWatched: false });
    try { assert.equal(runtime.probe().ready, true); assert.equal(runtime.probe().readiness, 'serve'); } finally { await runtime.close(); }
  });
});

// C5(6), owed before the first operator tenant: a slice primes under its own
// authority. The tenant start (which priming and a socket's contact both run)
// reads only realtime's own tables and makes no api call; each socket is still
// authorized by the api at admission (protocol.js). The actual preview wiring,
// with the database and the api replaced by doubles.
describe('realtime tenant start makes no api call', function () {
  it('RP_NO_API_AUTHORIZATION: the start initializer runs without calling the api', async function () {
    const fs = require('node:fs'), vm = require('node:vm'), { createRequire } = require('node:module');
    const ownership = require('../lib/realtime-ownership'), scope = require('../lib/storage/tenant-scope'), previous = scope.getTenancyMode();
    const filename = require.resolve('../lib/server/serve/preview-realtime'), local = createRequire(filename);
    const noop = async () => {}, apiCalls = [], queries = [];
    let initialize, role;
    const owned = ownership.create({ count: 1, ordinal: 0 });
    const connection = { end: noop, withTenant: async (tenant, fn) => fn(), query: async (sql, params) => { queries.push(params); return { rows: [] }; } };
    const overrides = {
      './role-readiness': require('./fixtures/role-readiness')(), './evaluator-readiness': { provisionTenant: noop },
      '../../storage/postgres-connection': async () => connection,
      '../../realtime-ownership/owner': { hold: () => ({ available: true, start: noop, close: noop }) },
      '../internal-api/clients': { socketAuthority: () => ({}) },
      '../realtime/api-client': { create: () => ({ authorizeSocket: async body => { apiCalls.push(body); return { denied: true }; }, executeSocketMutation: noop }) },
      './tenant-startup': { create: (tenants, window, init) => { initialize = init; return { addTenant () {}, ensure: noop, close: noop, tenants: () => [] }; } },
      '../realtime/protocol': { create: () => ({ close () {}, stats: () => ({}), fanout () {}, watched: () => false, watchedTenants: () => [], lagging: () => [], watchedCount: () => 0 }) },
      './registry-tenant-set': { openDemand: async () => ({ tenants: new Map(), resolver: { resolve: noop }, onRemove () {}, isActive: () => true, close: noop, stats: () => ({}) }) },
      '../../trusted-worker/postgres': { create: () => ({ scan: async () => new Map(), read: noop, current: () => null, state: () => ({ available: true, generation: 1 }), close: noop }) },
      '../../trusted-worker/lifecycle': async () => ({ close: noop, verify: noop }),
      '../realtime/window-read': { FRAME_DOMAINS: ['entries'], changes: () => Object.assign(noop, { stats: () => ({}) }), projection: () => ({}) },
      '../../storage/postgres-durable-replay': () => ({}),
      '../realtime/runtime': async () => ({ probe: () => ({ live: true, ready: true }), close: noop })
    };
    const sandbox = { module: { exports: {} }, process, console, setInterval: () => ({ unref () {} }), clearInterval () {},
      require: name => Object.hasOwn(overrides, name) ? overrides[name] : local(name) };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
    try {
      role = await sandbox.module.exports.boot({ registry: { namespace: 'rt_registry', maxTenants: 10, refreshMs: 500 },
        completedOutput: { namespace: 'ev_checkpoint', consumer: 'evaluator-test' }, trustedWorker: {}, tenants: new Map(), operationTimeoutMs: 100,
        ownership: owned, consumer: 'realtime-test', api: {}, admission: {}, namespaces: { checkpoint: 'ev_checkpoint' }, activity: { namespace: 'rt_control' }, maxRows: 100, maxBytes: 1000 });
      assert.equal(typeof initialize, 'function');
      await initialize(A);
      assert.equal(queries.length, 1, 'the checkpoint scope check ran');
      assert.deepEqual(apiCalls, [], 'RP_NO_API_AUTHORIZATION');
    } finally { await role?.close?.(); scope.setTenancyMode(previous); }
  });
});
