'use strict';

// Realtime builds the frame from its own window read (contracts C2(5), C2(6)
// as amended 2026-11-29, C2(9); lib/server/realtime/window-read.js). The
// actual runtime, level read and evaluator frame builder, over a modelled
// write clock and window: an api write adds a reading and moves the clock in
// one step. No database. Frames do not wait for the evaluator.
//
// Kept gate (round 4, C7(4)), with one red control recorded in the RT4 handoff:
//   RT_WINDOW_ONE_IN_FLIGHT: at most one window read in flight per tenant, and
//     writes that arrive during a read give exactly one follow-up read.
//     Red control: allow concurrent reads (no single-flight in runtime.js).
//   RT_WINDOW_SETTINGS_REREAD: a settings-only change (settings version or
//     policy generation, no write) re-reads the window once, and the frame
//     carries the new settings identity (C2(5) as clarified). Red control:
//     drop the settings key from runtime.js behind().
const assert = require('node:assert/strict');
const runtimeFactory = require('../lib/server/realtime/runtime');
const windowRead = require('../lib/server/realtime/window-read');
const environment = require('../lib/server/tenant-app/environment');
const { oid } = require('./support/object-id');

const A = '77777777-7777-4777-8777-00000000000a';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function model () {
  const env = environment({ settings: { enable: ['bgnow', 'delta', 'direction', 'simplealarms'], thresholds: { bgHigh: 200, bgTargetTop: 180, bgTargetBottom: 80, bgLow: 55 } } });
  const m = { env, identity: 'rt4-identity', settings: '1', policy: '1', stamp: 1, deleted: 0, generation: '1', readings: [], windowReads: 0, inFlight: 0, maxInFlight: 0, frames: [], hold: null };
  // One api write: the reading and the write clock commit together.
  m.write = (value, at = Date.now()) => {
    m.stamp++;
    m.readings.push({ domain: 'entries', document: { _id: oid('reading-' + value + '-' + at), type: 'sgv', sgv: value, date: at, dateString: new Date(at).toISOString(), direction: 'Flat' } });
  };
  // The level read's metadata (trusted-worker/postgres.js scan) and the window snapshot.
  m.trusted = { scan: async tenants => new Map(tenants.map(tenant => [tenant, { activity: { state: 'active' }, settings: m.settings, policy: m.policy, signature: { stamp: String(m.stamp), deleted: String(m.deleted) } }])) };
  m.replay = { level: true, async window () {
    m.windowReads++; m.inFlight++; m.maxInFlight = Math.max(m.maxInFlight, m.inFlight);
    try {
      const snapshot = { readings: [...m.readings], stamp: m.stamp, generation: m.generation };
      if (m.hold) await m.hold.promise;
      return { checkpoint: snapshot.stamp, progress: 'level-window', changed: true, bootstrapped: false, signature: { stamp: snapshot.stamp, deleted: m.deleted },
        generation: snapshot.generation, policy: null, expiresAt: null, rows: snapshot.readings };
    } finally { m.inFlight--; }
  } };
  m.holdReads = () => { let release; m.hold = { promise: new Promise(resolve => { release = resolve; }) }; m.hold.release = () => { m.hold = null; release(); }; };
  return m;
}

async function start (m, options = {}) {
  const language = require('../lib/language')();
  return runtimeFactory({ levelMs: 60000, flushMs: 2, concurrency: 2,
    readCurrent: async tenant => ({ tenant, identity: m.identity, env: m.env, settingsVersion: m.settings, policyGeneration: m.policy }),
    watched: () => [A], isWatched: () => true, readRevisions: windowRead.changes({ trusted: m.trusted }),
    create: current => windowRead.projection({ replay: m.replay, current, operationWindow: { currentGeneration: () => m.operationGeneration ?? m.generation }, maxRows: 1000, maxBytes: 4194304, language }),
    fanout: async ({ next }) => { (m.identities ||= []).push(next.identity); m.frames.push((next.frame.sgvs || []).map(row => row.mgdl ?? row.sgv)); },
    ...options });
}
const until = async (predicate, ms = 2000) => { const end = Date.now() + ms; while (!predicate()) { if (Date.now() > end) return false; await sleep(2); } return true; };

describe('realtime window read (C2(5), C2(6), C2(9))', function () {
  this.timeout(20000);
  const scope = require('../lib/storage/tenant-scope');
  let previous;
  before(function () { previous = scope.getTenancyMode(); scope.setTenancyMode('multi'); });
  after(function () { scope.setTenancyMode(previous); });

  it('sends a frame once the committed write is read, without waiting for the evaluator', async function () {
    const m = model(), runtime = await start(m);
    try {
      m.write(120); runtime.wake(A);
      assert.ok(await until(() => m.frames.length === 1), 'a frame for the write');
      assert.deepEqual(m.frames.at(-1), [120]);
      // An unchanged write clock reads nothing.
      const reads = m.windowReads; runtime.wake(A); await sleep(10); await runtime.tick();
      assert.equal(m.windowReads, reads);
    } finally { await runtime.close(); }
  });

  it('RT_WINDOW_ONE_IN_FLIGHT: at most one read in flight per tenant; writes during a read give exactly one follow-up', async function () {
    const m = model(), runtime = await start(m);
    try {
      m.write(110); runtime.wake(A); assert.ok(await until(() => m.frames.length === 1));
      const before = m.windowReads;
      m.holdReads(); m.write(111); runtime.wake(A);
      assert.ok(await until(() => m.inFlight === 1), 'the first read is in flight');
      for (let i = 0; i < 5; i++) { m.write(112 + i); runtime.wake(A); await sleep(5); }
      m.hold.release();
      assert.ok(await until(() => m.frames.at(-1)?.at(-1) === 116), 'the follow-up read carries every write');
      await sleep(20); await runtime.tick();
      assert.equal(m.maxInFlight, 1, 'one read in flight at a time');
      assert.equal(m.windowReads - before, 2, 'one read, then exactly one follow-up for the five writes during it');
    } finally { m.hold?.release(); await runtime.close(); }
  });

  it('RT_WINDOW_SETTINGS_REREAD: a settings or policy change with no write re-reads once; the frame carries the new identity', async function () {
    const m = model(), runtime = await start(m);
    try {
      m.write(130); runtime.wake(A); assert.ok(await until(() => m.frames.length === 1));
      for (const [change, identity] of [[() => { m.settings = '2'; }, 'rt4-identity-settings-2'], [() => { m.policy = '2'; }, 'rt4-identity-policy-2']]) {
        const reads = m.windowReads, sent = m.frames.length;
        change(); m.identity = identity; runtime.wake(A);
        assert.ok(await until(() => m.frames.length === sent + 1), 'a frame after the settings change, with no write');
        assert.equal(m.identities.at(-1), identity);
        assert.equal(runtime.last(A).identity, identity);
        assert.deepEqual(m.frames.at(-1), [130]);
        // Level again: further checks read nothing.
        runtime.wake(A); await sleep(10); await runtime.tick();
        assert.equal(m.windowReads - reads, 1, 'exactly one re-read');
      }
    } finally { await runtime.close(); }
  });

  it('C2(9): a restore generation change between reads resets the frame; a snapshot of another generation is withheld', async function () {
    const m = model(), restored = [], runtime = await start(m, { onRestore: tenant => restored.push(tenant) });
    try {
      m.write(100); runtime.wake(A); assert.ok(await until(() => m.frames.length === 1));
      m.generation = '2'; m.write(101); runtime.wake(A);
      assert.ok(await until(() => restored.length === 1));
      assert.deepEqual(restored, [A]);
      // The operation window names another generation than the snapshot shows.
      const sent = m.frames.length;
      m.operationGeneration = '3'; m.write(102); runtime.wake(A); await sleep(20);
      assert.equal(m.frames.length, sent, 'no frame from a snapshot of another generation');
      m.operationGeneration = undefined; runtime.wake(A);
      assert.ok(await until(() => m.frames.length === sent + 1), 'read again once the generations agree');
    } finally { await runtime.close(); }
  });

  it('C2(7): a cold first read waits a jittered moment only while every refresh slot is busy', async function () {
    const delays = [];
    const setTimer = (fn, ms) => { if (ms < runtimeFactory.COLD_JITTER_MS && ms !== 2) delays.push(ms); return setTimeout(fn, 0); };
    const m = model(), runtime = await start(m, { setTimer, random: () => 0.5, concurrency: 1 });
    try {
      m.write(100);
      await Promise.allSettled([runtime.refresh(A)]);
      assert.deepEqual(delays, [], 'a free slot starts at once');
    } finally { await runtime.close(); }
  });
});
