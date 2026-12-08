'use strict';
/* CGM Hub "Why it happens": spike / dip detection, automatic context, pattern finder, before / after. */
const assert = require('assert');
const W = require('../cgm-hub/why.js');

const MIN = 60000, HOUR = 3600000, DAY = 86400000;
// a fixed Monday so the time-of-day buckets do not depend on when the test runs (local time)
const at = (d, h, m) => new Date(2026, 0, 5 + d, h, m || 0).getTime();
const series = (t0, mgs) => mgs.map((mg, i) => ({ t: t0 + i * 5 * MIN, mg }));
const tr = (t, o) => Object.assign({ t, insulin: 0, carbs: 0, notes: '', eventType: '', raw: {}, fat: 0, protein: 0, nutrients: null, duration: 0, mood: 0 }, o);

describe('cgm-hub why: detect', function () {
  it('finds a spike and a dip, with the peak and the start', function () {
    const pts = series(at(0, 17), [150, 170, 185, 200, 230, 210, 185, 170, 150, 100, 70, 65, 68, 90, 110]);
    const out = W.detect(pts);
    assert.strictEqual(out.length, 2);
    assert.strictEqual(out[0].kind, 'spike');
    assert.strictEqual(out[0].mg, 230);
    assert.strictEqual(out[0].start, pts[2].t);
    assert.strictEqual(out[1].kind, 'dip');
    assert.strictEqual(out[1].mg, 65);
  });
  it('ignores a single reading', function () {
    assert.strictEqual(W.detect(series(at(0, 12), [120, 200, 130])).length, 0);
  });
  it('a gap in the data ends the run', function () {
    const a = series(at(0, 12), [190, 200]);
    const b = series(at(0, 15), [210, 220]);
    assert.strictEqual(W.detect(a.concat(b)).length, 2);
  });
});

describe('cgm-hub why: contextFor', function () {
  const sw = (kind, start) => ({ id: kind + ':x', kind, start, t: start + 30 * MIN, mg: kind === 'spike' ? 230 : 60 });
  it('flags a bolus given long after eating, and a high-fat meal, and reads the cycle', function () {
    const meal = at(0, 17, 0);
    const env = {
      trs: [tr(meal, { carbs: 60, fat: 30, notes: 'Pizza' }), tr(meal + 25 * MIN, { insulin: 6 })],
      series: series(meal - 10 * MIN, [110, 115, 120]), cycle: () => ({ phase: 'luteal', day: 22 }),
    };
    const ctx = W.contextFor(sw('spike', meal + 70 * MIN), env);
    assert.ok(ctx.flags.includes('latebolus'));
    assert.ok(ctx.flags.includes('highfat'));
    assert.ok(ctx.flags.includes('luteal'));
    assert.strictEqual(ctx.meal.bolusMin, 25);
    assert.strictEqual(ctx.cycleDay, 22);
    assert.ok(W.flagLines(ctx).some((l) => /Bolus 25 min after eating/.test(l)));
    assert.ok(W.flagLines(ctx).some((l) => /Luteal phase, day 22/.test(l)));
  });
  it('flags a meal with no bolus', function () {
    const meal = at(0, 12);
    const ctx = W.contextFor(sw('spike', meal + 60 * MIN), { trs: [tr(meal, { carbs: 50 })], series: [] });
    assert.ok(ctx.flags.includes('nobolus'));
  });
  it('an on-time bolus is not flagged', function () {
    const meal = at(0, 12);
    const ctx = W.contextFor(sw('spike', meal + 60 * MIN), { trs: [tr(meal, { carbs: 50, insulin: 5 })], series: [] });
    assert.ok(!ctx.flags.includes('nobolus') && !ctx.flags.includes('latebolus'));
    assert.strictEqual(ctx.meal.units, 5);
  });
  it('a dip after a meal bolus plus a correction counts as stacked insulin', function () {
    const meal = at(0, 18);
    const ctx = W.contextFor(sw('dip', meal + 3 * HOUR), { trs: [tr(meal, { carbs: 40, insulin: 4 }), tr(meal + 2 * HOUR, { insulin: 2 })], series: [] });
    assert.ok(ctx.flags.includes('stacked'));
  });
  it('a low treatment is not a meal, and a spike after it is a rebound', function () {
    const low = at(0, 3);
    const ctx = W.contextFor(sw('spike', low + 90 * MIN), { trs: [tr(low, { carbs: 15, notes: 'jelly beans', raw: { lowTreat: true } })], series: [] });
    assert.strictEqual(ctx.meal, null);
    assert.ok(ctx.flags.includes('rebound'));
  });
  it('picks up exercise from the watch, short sleep, low mood and a recent setting change', function () {
    const s0 = at(1, 16);
    const env = {
      trs: [tr(s0 - 2 * HOUR, { eventType: 'Mood', mood: 2 })], series: [],
      health: () => ({ sleepMin: 300, exercise: [{ start: s0 - 3 * HOUR, end: s0 - 2 * HOUR }] }),
      changes: [{ t: s0 - 2 * DAY, what: 'ratio' }],
    };
    const f = W.contextFor(sw('dip', s0), env).flags;
    ['exercise', 'sleep', 'lowmood', 'newsetting'].forEach((k) => assert.ok(f.includes(k), k));
  });
});

// build n swings for a group with chosen flags
const mk = (kind, tod, flags, extra) => Object.assign({ id: Math.random().toString(36), kind, tod, flags: flags || [], tags: [], start: Date.now() - Math.random() * DAY, meal: null, corr: null }, extra || {});

describe('cgm-hub why: analyze', function () {
  it('needs at least three swings at a similar time before it says anything', function () {
    const a = W.analyze([mk('spike', 'evening', ['luteal']), mk('spike', 'evening', ['luteal'])]);
    assert.strictEqual(a.groups.length, 0);
  });
  it('ranks what keeps showing up and says how many', function () {
    const list = [
      mk('spike', 'evening', ['luteal', 'latebolus']), mk('spike', 'evening', ['luteal', 'latebolus']), mk('spike', 'evening', ['luteal']),
      mk('spike', 'evening', ['follicular', 'highfat']), mk('spike', 'morning', ['follicular']), mk('spike', 'morning', ['follicular']), mk('spike', 'morning', ['luteal']),
    ];
    const g = W.analyze(list).groups.find((x) => x.tod === 'evening');
    assert.strictEqual(g.n, 4);
    assert.strictEqual(g.contrib[0].key, 'luteal');
    assert.strictEqual(g.contrib[0].k, 3);
    assert.ok(g.contrib.some((c) => c.key === 'latebolus' && c.k === 2));
    assert.strictEqual(g.conf, 'early');
  });
  it('something true of most swings everywhere is shown as common, not as a cause', function () {
    const list = [];
    for (let i = 0; i < 4; i++) list.push(mk('spike', 'evening', ['luteal']));
    for (let i = 0; i < 4; i++) list.push(mk('spike', 'morning', ['luteal']));
    const g = W.analyze(list).groups[0];
    assert.ok(g.common.some((c) => c.key === 'luteal'));
    assert.ok(!g.contrib.some((c) => c.key === 'luteal'));
  });
  it('your own tags count as contributors, and Nothing I can think of does not', function () {
    const list = [mk('dip', 'night', [], { tags: ['alcohol'] }), mk('dip', 'night', [], { tags: ['alcohol'] }), mk('dip', 'night', [], { tags: ['unknown'] })];
    const g = W.analyze(list).groups[0];
    assert.strictEqual(g.contrib[0].key, 'alcohol');
    assert.ok(!g.contrib.some((c) => c.key === 'unknown'));
    assert.strictEqual(g.unexplained, 1);
  });
  it('raises a weak carb ratio only when meals were dosed on time, started in range and nothing else explains them', function () {
    const meal = { units: 5, pre: 110, bolusMin: 0 };
    const list = [mk('spike', 'evening', [], { meal }), mk('spike', 'evening', [], { meal }), mk('spike', 'evening', [], { meal }), mk('spike', 'evening', ['highfat'], { meal })];
    const h = W.analyze(list).groups[0].hyp;
    assert.strictEqual(h.length, 1);
    assert.strictEqual(h[0].key, 'icr_weak');
    assert.strictEqual(h[0].k, 3);
  });
  it('does not raise a setting when your tags explain the swings', function () {
    const meal = { units: 5, pre: 110, bolusMin: 0 };
    const list = [mk('spike', 'evening', [], { meal, tags: ['stress'] }), mk('spike', 'evening', [], { meal, tags: ['alcohol'] }), mk('spike', 'evening', [], { meal, tags: ['sick'] })];
    assert.strictEqual(W.analyze(list).groups[0].hyp.length, 0);
  });
  it('dips with no food and no insulin around raise long-acting insulin; dips after a correction raise the correction factor', function () {
    const night = [mk('dip', 'night'), mk('dip', 'night'), mk('dip', 'night')];
    assert.strictEqual(W.analyze(night).groups[0].hyp[0].key, 'basal_high');
    const corr = [1, 2, 3].map(() => mk('dip', 'afternoon', [], { corr: { n: 1, units: 2 } }));
    assert.strictEqual(W.analyze(corr).groups[0].hyp[0].key, 'isf_strong');
  });
  it('notes when most supporting swings share a cycle phase', function () {
    const meal = { units: 5, pre: 110, bolusMin: 0 };
    const list = [1, 2, 3, 4].map(() => mk('spike', 'evening', ['luteal'], { meal }));
    assert.strictEqual(W.analyze(list).groups[0].hyp[0].phase, 'luteal');
  });
  it('confidence firms up with more swings', function () {
    const n = (c) => W.analyze(Array.from({ length: c }, () => mk('spike', 'evening'))).groups[0].conf;
    assert.deepStrictEqual([n(3), n(5), n(8)], ['early', 'building', 'steady']);
  });
});

describe('cgm-hub why: before / after', function () {
  it('reads the window out of a change', function () {
    assert.deepStrictEqual(W.parseWin('16:00–22:00'), [16, 22]);
    assert.deepStrictEqual(W.parseWin('06:00–24:00'), [6, 24]);
    assert.strictEqual(W.parseWin('all day'), null);
    assert.strictEqual(W.parseWin(''), null);
  });
  it('counts swings per day inside the window only, and is honest about too few days', function () {
    const s = (kind, h) => ({ kind, start: at(0, h) });
    const before = [s('spike', 18), s('spike', 19), s('spike', 8), s('dip', 17)];
    const after = [s('spike', 18)];
    const c = W.compare(before, after, { win: [16, 22], daysBefore: 14, daysAfter: 2 });
    assert.strictEqual(c.spike.before, 2 / 14);
    assert.strictEqual(c.spike.after, 0.5);
    assert.strictEqual(c.dip.before, 1 / 14);
    assert.strictEqual(c.conf, 'tooearly');
    assert.strictEqual(W.compare([], [], { daysBefore: 14, daysAfter: 8 }).conf, 'fair');
  });
  it('compact packets stay small', function () {
    const list = [];
    for (let i = 0; i < 40; i++) list.push(mk('spike', ['night', 'morning', 'afternoon', 'evening'][i % 4], ['luteal', 'latebolus']));
    const p = W.compact(W.analyze(list), 14);
    assert.ok(p.groups.length <= 4);
    assert.ok(JSON.stringify(p).length < 1200);
  });
});
