'use strict';

// Realtime builds the frame from its own window read (contracts C2(5), C2(6),
// C2(9); lib/server/realtime/window-read.js). The actual runtime, level read,
// snapshot gate and evaluator frame builder, over a modelled completed-work row
// and window: an api write adds a reading and advances the row's observed
// clock in one step (lib/writer-driven marks in the writer's transaction); the
// evaluator completes (completed := observed), hands the alarm off and wakes
// realtime (evaluator-preview.js onCommit and onRevision). No database.
//
// Kept gates (round 4, C7(4)), each with one red control recorded in the RT4
// handoff:
//   RT_WINDOW_FRAME_AFTER_ALARM: a frame carrying a reading is never sent
//     before that reading's alarm handoff was accepted (lastHandoffAcceptedAt).
//     Red control: remove the completed-clock wait (covered() always true).
//   RT_WINDOW_ONE_READ_PER_COMPLETION: window reads per evaluator completion.
//     Red control: read on every write-clock move.
const assert = require('node:assert/strict');
const runtimeFactory = require('../lib/server/realtime/runtime');
const windowRead = require('../lib/server/realtime/window-read');
const environment = require('../lib/server/tenant-app/environment');
const { oid } = require('./support/object-id');

const A = '77777777-7777-4777-8777-00000000000a';
const NULLS = [null, null, null, null, null, null];
const CLOCK = 0; // lib/pgstream/work-state.js SOURCES index of 'clock'
const COMPLETED = { table: '"rt4_eval".tenant_consumer_checkpoint', consumer: 'evaluator-rt4-completed' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function model () {
  const env = environment({ settings: { enable: ['bgnow', 'delta', 'direction', 'simplealarms'], thresholds: { bgHigh: 200, bgTargetTop: 180, bgTargetBottom: 80, bgLow: 55 } } });
  const identity = 'rt4-identity';
  const m = {
    env, identity, stamp: 1, generation: '1', readings: [], windowReads: 0, frames: [], handoffs: new Map(), events: [],
    row: { tenant: A, contract_digest: 'd', work_version: 2, work_enabled: true, work_observed: [...NULLS], work_completed: [...NULLS],
      output_identity: identity, output_revision: '0', output_restore_generation: '1' }
  };
  // One api write: the reading and the pending mark commit together.
  m.write = (value, at = Date.now()) => {
    const id = oid('reading-' + value + '-' + at);
    m.stamp++;
    m.readings.push({ domain: 'entries', document: { _id: id, type: 'sgv', sgv: value, date: at, dateString: new Date(at).toISOString(), direction: 'Flat' } });
    m.row = { ...m.row, work_observed: m.row.work_observed.map((v, i) => i === CLOCK ? String(Math.max(Number(v ?? 0) + 1, m.stamp)) : v) };
    return { value, at };
  };
  // One evaluator completion: covers everything observed, then the alarm
  // handoff for the newest reading is accepted, then realtime is woken.
  m.complete = () => {
    m.row = { ...m.row, work_completed: [...m.row.work_observed], output_revision: String(Number(m.row.output_revision) + 1) };
    const newest = m.readings.at(-1)?.document;
    if (newest && newest.sgv >= 300) m.handoffs.set(newest.sgv, m.events.push('handoff:' + newest.sgv));
  };
  // The level read's database answer and the window snapshot.
  m.connection = { readOnly: async () => ({ rows: [{ ...m.row }] }) };
  m.trusted = { scan: async tenants => new Map(tenants.map(tenant => [tenant, { activity: { state: 'active' } }])) };
  m.replay = { level: true, async window ({ gate }) {
    m.windowReads++;
    const snapshot = { row: { ...m.row }, readings: [...m.readings], stamp: m.stamp };
    await gate({ query: async () => ({ rows: [snapshot.row] }), head: { stamp: String(snapshot.stamp), deleted: '0', generation: m.generation } });
    return { checkpoint: snapshot.stamp, progress: 'level-window', changed: true, bootstrapped: false, signature: { stamp: snapshot.stamp, deleted: 0 },
      generation: m.generation, policy: null, expiresAt: null, rows: snapshot.readings };
  } };
  return m;
}

async function start (m, options = {}) {
  const language = require('../lib/language')();
  const readRevisions = windowRead.completions({ connection: m.connection, completed: COMPLETED, trusted: m.trusted });
  return runtimeFactory({ levelMs: 60000, flushMs: 2, concurrency: 2,
    readCurrent: async tenant => ({ tenant, identity: m.identity, env: m.env }),
    watched: () => [A], isWatched: () => true, readRevisions,
    create: current => windowRead.projection({ replay: m.replay, current, completed: COMPLETED, maxRows: 1000, maxBytes: 4194304, language }),
    fanout: async ({ next }) => { const sgvs = (next.frame.sgvs || []).map(row => row.mgdl ?? row.sgv); m.frames.push(sgvs); for (const sgv of sgvs) m.events.push('frame:' + sgv); },
    ...options });
}

describe('realtime window read (C2(5), C2(6), C2(9))', function () {
  this.timeout(20000);
  const scope = require('../lib/storage/tenant-scope');
  let previous;
  before(function () { previous = scope.getTenancyMode(); scope.setTenancyMode('multi'); });
  after(function () { scope.setTenancyMode(previous); });

  it('RT_WINDOW_FRAME_AFTER_ALARM: a frame carrying a reading never precedes its alarm handoff', async function () {
    const m = model(), runtime = await start(m);
    try {
      m.write(120, Date.now() - 2000); m.complete(); runtime.wake(A); await runtime.tick();
      // An urgent reading: the api hints realtime at once (C2(1)); the
      // evaluator completes later. Realtime's level passes run meanwhile.
      m.write(350, Date.now() - 1000); runtime.wake(A); await sleep(10); await runtime.tick(); await runtime.tick();
      m.complete(); runtime.wake(A); await sleep(10); await runtime.tick();
      const frame = m.events.indexOf('frame:350'), handoff = m.events.indexOf('handoff:350');
      assert.notEqual(handoff, -1, 'the alarm was handed off');
      assert.notEqual(frame, -1, 'the reading reached a frame');
      assert.ok(handoff < frame, 'the frame carrying 350 followed its alarm handoff: ' + JSON.stringify(m.events));
    } finally { await runtime.close(); }
  });

  it('RT_WINDOW_ONE_READ_PER_COMPLETION: a burst of writes costs one window read, on the completion that covers it', async function () {
    const m = model(), runtime = await start(m);
    try {
      m.write(110); m.complete(); runtime.wake(A); await runtime.tick();
      const before = m.windowReads;
      for (let i = 0; i < 5; i++) { m.write(111 + i); runtime.wake(A); await sleep(5); await runtime.tick(); }
      assert.equal(m.windowReads - before, 0, 'no window read before the evaluator completes');
      m.complete(); runtime.wake(A); await sleep(5); await runtime.tick(); runtime.wake(A); await runtime.tick(); await runtime.tick();
      assert.equal(m.windowReads - before, 1, 'one read for the one completion covering five writes');
      assert.deepEqual(m.frames.at(-1).slice(-1), [115]);
      // A completion that changes nothing (a time-only cycle) is not a new completion.
      m.row = { ...m.row, output_revision: String(Number(m.row.output_revision) + 1) }; runtime.wake(A); await sleep(5); await runtime.tick();
      assert.equal(m.windowReads - before, 1);
    } finally { await runtime.close(); }
  });

  it('withholds a frame whose snapshot shows an uncovered write, and reads again at the next completion', async function () {
    const m = model(), runtime = await start(m);
    try {
      m.write(100); m.complete();
      // Between the level read and the window snapshot a new write lands.
      const window = m.replay.window;
      m.replay.window = async options => { m.write(101); m.replay.window = window; return window(options); };
      runtime.wake(A); await sleep(5); await runtime.tick();
      assert.equal(m.frames.length, 0, 'no frame from a snapshot the completion does not cover');
      m.complete(); runtime.wake(A); await sleep(5); await runtime.tick();
      assert.deepEqual(m.frames.at(-1), [100, 101]);
    } finally { await runtime.close(); }
  });

  it('C2(9): a restore generation change between reads resets the frame', async function () {
    const m = model(), restored = [], runtime = await start(m, { onRestore: tenant => restored.push(tenant) });
    try {
      m.write(100); m.complete(); runtime.wake(A); await sleep(5); await runtime.tick();
      m.generation = '2'; m.row = { ...m.row, output_restore_generation: '2' }; m.write(101); m.complete();
      runtime.wake(A); await sleep(5); await runtime.tick();
      assert.deepEqual(restored, [A]);
      // A snapshot whose completion was made under another generation is withheld.
      m.row = { ...m.row, output_restore_generation: '1' }; m.write(102); m.complete(); m.row = { ...m.row, output_restore_generation: '1' };
      const sent = m.frames.length; runtime.wake(A); await sleep(5); await runtime.tick();
      assert.equal(m.frames.length, sent);
    } finally { await runtime.close(); }
  });

  it('C2(7): a cold first read waits a jittered moment only while every refresh slot is busy', async function () {
    const delays = [];
    const setTimer = (fn, ms) => { if (ms < runtimeFactory.COLD_JITTER_MS && ms !== 2) delays.push(ms); return setTimeout(fn, 0); };
    const m = model(), runtime = await start(m, { setTimer, random: () => 0.5, concurrency: 1 });
    try {
      m.write(100); m.complete();
      await Promise.allSettled([runtime.refresh(A)]);
      assert.deepEqual(delays, [], 'a free slot starts at once');
    } finally { await runtime.close(); }
  });
});
