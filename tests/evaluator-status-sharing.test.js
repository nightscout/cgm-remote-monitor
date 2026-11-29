'use strict';

// One device-status copy per resident row (decision evaluator-memory-round4,
// C2(a)). With the window levers on, a status fitStatuses leaves whole shares
// the evaluator's prepared document with the resident window row, as every
// other domain does; a fitted status does not, because it can re-enter the
// browser frame in full after a newer status is deleted.
//
// Gate: the level component through a resident, at the round-3 switch set,
// gives the full read's cycle result byte for byte (tests/lib/resident-window
// differential, the off arm reading in full every cycle), with whole statuses
// shared and fitted ones not.
// Controls: sharing fitted statuses too must fail the self-check and the
// differential; sharing no status must fail the sharing count.
const assert = require('node:assert/strict');
const scope = require('../lib/storage/tenant-scope');
const evaluator = require('../lib/data/tenant-projection-evaluator');
const clock = require('./lib/views-replay/clock');
const brokenModule = require('./lib/clinical-working-set/control');
const { TENANT, ENVS, replay, arms, cycle, gone, status } = require('./lib/resident-window/differential');
const { MIN, HOUR } = require('./lib/views-equality/fixtures');

// The round-3 switch set (k-base campaign evaluator roleEnv): levers all,
// resident working set on, encode-delta on.
const ROUND3 = { residentWorkingSet: true, encodeDelta: true };
const FULL = { residentWorkingSet: false, encodeDelta: false };
const what = 'the resident window with shared statuses gives the full read\'s cycle result';
const NEEDLE = '            if (given !== null) sources.devicestatus = sources.devicestatus.filter((row, i) => groups.devicestatus[i] === given[i]);';
const control = replacement => brokenModule('../lib/data/tenant-projection-evaluator', NEEDLE, replacement);

// A factory whose replay hands back each resident it reads, so the test can count what is shared.
function observed (made = evaluator) {
  const seen = { resident: null };
  const factory = options => made({ ...options, replay: { ...options.replay, async window (o) { const r = await options.replay.window(o); seen.resident = r.resident; return r; } } });
  return { seen, factory };
}
const statusRows = resident => resident.rows.filter(row => row.domain === 'devicestatus');

describe('evaluator resident window: one device-status copy per row (C2(a))', function () {
  this.timeout(300000);
  let previous;
  beforeEach(() => { previous = scope.getTenancyMode(); scope.setTenancyMode('multi'); clock.install(); });
  afterEach(() => { clock.uninstall(); scope.setTenancyMode(previous); });

  // A device that stopped uploading: statuses every 5 minutes from 10 h to 8 h
  // ago, all older than the loop look-back (6 h plus 1 h). The 10 newest stay
  // whole and are the frame's statuses (ddata.js recentDeviceStatus); the 15
  // others are fitted. Deleting the newest brings the 11th into the frame
  // whole, read from the resident (it is below the delete's mark).
  async function reentry (made, { checkMs = 86400000 } = {}) {
    const { seen, factory } = observed(made);
    const pair = arms(() => ENVS.loop(), 'all', { factory, on: ROUND3, off: FULL, what, onDb: { checkMs }, offDb: { resident: false } });
    const now = Math.floor(clock.RealDate.now() / MIN) * MIN, t0 = now - 10 * HOUR;
    try {
      const seed = [];
      for (let n = 0; n <= 120; n += 5) seed.push(status('s-' + n, t0 + n * MIN));
      pair.write(seed, { at: now, exact: false });
      let at = now;
      await cycle(pair, at, { label: 'first' });
      at += MIN; await cycle(pair, at, { time: true, label: 'time only' });
      const rows = statusRows(seen.resident);
      const shared = rows.filter(row => row.shared).length;
      const fittedIds = new Set(); for (let n = 0; n <= 120; n += 5) fittedIds.add('s-' + n);
      const older = rows.filter(row => fittedIds.has(row.id));
      // The 10 newest older statuses of each pair stay whole (window-levers RECENT_PER_PAIR).
      const wholeOlder = new Set(older.map(row => row.id).sort((a, b) => Number(b.slice(2)) - Number(a.slice(2))).slice(0, 10));
      const result = { shared, total: rows.length, fittedShared: older.filter(row => !wholeOlder.has(row.id) && row.shared).length,
        wholeShared: rows.filter(row => !fittedIds.has(row.id) || wholeOlder.has(row.id)).filter(row => row.shared).length,
        wholeTotal: rows.filter(row => !fittedIds.has(row.id) || wholeOlder.has(row.id)).length };
      // Delete the newest older status: the next older one becomes one of the 10 and is read whole from the resident.
      const newestOlder = [...wholeOlder][0];
      pair.write([gone('devicestatus', newestOlder)], { at });
      at += MIN; const after = await cycle(pair, at, { label: 'newest older status deleted' });
      at += MIN; await cycle(pair, at, { time: true, label: 'time only after the delete' });
      result.differences = pair.on.db.counters.differences;
      result.checks = pair.on.db.counters.checks;
      result.modes = { tail: pair.on.db.counters.tail, full: pair.on.db.counters.full };
      result.frameStatuses = after.frame.devicestatus.length;
      return result;
    } finally { pair.close(); }
  }

  it('shares every whole status and no fitted one, and gives the full read\'s result after a fitted status re-enters whole', async function () {
    const r = await reentry(evaluator);
    assert.equal(r.total, 25, 'the window holds the statuses');
    assert.equal(r.wholeTotal, 10);
    assert.equal(r.wholeShared, r.wholeTotal, 'WHOLE_STATUSES_SHARE_THE_PREPARED_COPY');
    assert.equal(r.fittedShared, 0, 'FITTED_STATUSES_KEEP_THEIR_OWN_WHOLE_COPY');
    assert.ok(r.modes.tail >= 1, 'the delete was read as a tail');
  });

  it('passes its self-check on every read', async function () {
    const r = await reentry(evaluator, { checkMs: 0 });
    assert.ok(r.checks >= 1); assert.equal(r.differences, 0, 'SHARED_STATUS_EQUALS_THE_STORED_ROW');
  });

  it('gives the full read\'s result on every minute of the replay at the round-3 switch set', async function () {
    const { seen, factory } = observed();
    let pair;
    assert.equal(await replay({ minutes: 1200, levers: 'all', on: ROUND3, off: FULL, what, factory, offDb: { resident: false }, seen: made => { pair = made; } }), 1201);
    assert.ok(statusRows(seen.resident).some(row => row.shared), 'statuses were shared');
    assert.equal(pair.on.db.counters.differences, 0);
  });

  it('gives the full read\'s result over the replay with the self-check on every read', async function () {
    let pair;
    assert.equal(await replay({ minutes: 620, levers: 'all', on: ROUND3, off: FULL, what, onDb: { checkMs: 0 }, offDb: { resident: false }, seen: made => { pair = made; } }), 621);
    assert.ok(pair.on.db.counters.checks > 100, 'checks ' + pair.on.db.counters.checks); assert.equal(pair.on.db.counters.differences, 0);
  });

  // ---- Controls: each wrong build must be detected.
  it('control: sharing fitted statuses too fails the self-check', async function () {
    const r = await reentry(control('            sources.devicestatus = sources.devicestatus;'), { checkMs: 0 });
    assert.ok(r.differences > 0, 'CONTROL_MUST_GO_RED: the self-check counts the fitted copy as a difference');
  });
  it('control: sharing fitted statuses too, unchecked, gives a frame other than the full read\'s', async function () {
    await assert.rejects(reentry(control('            sources.devicestatus = sources.devicestatus;')),
      error => error instanceof assert.AssertionError && /byte for byte/.test(error.message));
  });
  it('control: sharing no status (the round-3 build) fails the sharing count', async function () {
    const r = await reentry(control('            if (given !== null) sources.devicestatus = [];'));
    assert.throws(() => assert.equal(r.wholeShared, r.wholeTotal, 'WHOLE_STATUSES_SHARE_THE_PREPARED_COPY'), assert.AssertionError);
    assert.equal(r.wholeShared, 0);
  });
});
