'use strict';

// Fixed-fixture scenarios of the level evaluator (decision
// evaluator-switches-adopted): one shipping component per scenario, at fixed
// instants, each cycle result as text. tests/evaluator-adopted-mechanisms.test.js
// compares them with the cycle texts recorded at core c0c460d82 with the four
// switches off (the full rebuild), which there equalled the four switches on.
// Synthetic data only.
//
//   loopingDay   a level window without a resident (window levers: fitted
//                statuses and shared copies; the resident working set): a
//                synthetic looping day built to make the device-status window
//                matter, acquisition, time-only cycles, a new reading and
//                status, a read after the window expires; warm or with an
//                eviction before each acquisition.
//   residentDay  the resident window stand-in (memory-replay.js): 30 h of
//                readings, statuses that stop 8 h ago, then a recent status,
//                the newest older status deleted (the eleventh re-enters the
//                frame whole), an older status edited in place, a same-id
//                reading edit, a treatment edit; 41 minutes (adds the
//                acquisition delta).
//   mutations    the quiet replay timeline through the resident window with
//                edited, deleted, back-dated and re-timed records, a restore,
//                a settings change, an eviction, a window time that is not
//                canonical and a status the loader's order is not total for.
//
// root: the tree whose lib/ and tests/lib/ are used (default this one).
// options: extra component options (none on a tree without the switches).
// make: the component factory (default the tree's tenant-projection-evaluator).
// after(result, label): awaited after each cycle (the gate completes it).
const path = require('node:path');

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 21, 12, 0, 0);
const iso = ms => new Date(ms).toISOString();
const copy = value => JSON.parse(JSON.stringify(value));
const THRESHOLDS = { bgHigh: 200, bgTargetTop: 180, bgTargetBottom: 80, bgLow: 55 };
const LOOP = ['bgnow', 'delta', 'direction', 'rawbg', 'iob', 'cob', 'profile', 'basal', 'pump', 'openaps', 'loop', 'timeago', 'simplealarms', 'devicestatus',
  'careportal', 'bwp', 'ar2', 'sage', 'cage', 'iage', 'bage', 'upbat'];
const TENANT = '22222222-2222-4222-8222-222222222222';

const row = (domain, doc) => ({ domain, id_kind: 'string', doc });
const gone = (domain, id) => ({ domain, id_kind: 'string', _id: id, remove: true });
const reading = (id, sgv, date) => row('entries', { _id: id, type: 'sgv', sgv, date, dateString: iso(date), direction: 'Flat', device: 'synthetic' });
const status = (id, at, battery = 70) => row('devicestatus', { _id: id, device: 'openaps://synthetic', created_at: iso(at), uploaderBattery: battery,
  pump: { clock: iso(at), reservoir: 80, battery: { percent: 60 }, status: { status: 'normal', bolusing: false } },
  openaps: { iob: { iob: 1.2, basaliob: 0.4, activity: 0.01, time: iso(at) },
    suggested: { bg: 140, eventualBG: 150, temp: 'absolute', rate: 0.8, duration: 30, reason: 'synthetic', timestamp: iso(at) },
    enacted: { bg: 140, temp: 'absolute', rate: 0.8, duration: 30, received: true, reason: 'synthetic', timestamp: iso(at) } } });

// The looping day (synthetic): an oref rig every five minutes, a Loop phone
// that stopped eight hours ago (its ten newest statuses are older than every
// plugin look-back and the frame still carries them), an uploader that sends
// uploaderBattery, a pump clock ahead, carbs through the day, statuses that
// are not ordinary, and newest-of-a-kind treatments the loader writes into.
function history (now) {
  const entries = [], devicestatus = [], treatments = [];
  for (let t = now - 2 * DAY; t <= now; t += 5 * MIN) {
    const k = (t - now) / (5 * MIN);
    entries.push({ type: 'sgv', sgv: 120 + Math.round(40 * Math.sin(k / 9)), date: t, dateString: iso(t), direction: 'Flat', device: 'window-levers' });
  }
  const pred = (base) => Array.from({ length: 48 }, (_, i) => base - i);
  for (let t = now - 26 * HOUR; t <= now; t += 5 * MIN) {
    const k = Math.round((now - t) / (5 * MIN));
    devicestatus.push({ device: 'openaps://rig', created_at: iso(t), utcOffset: 0,
      uploader: { battery: 40 + (k % 50) },
      pump: { clock: iso(t), reservoir: 100 + (k % 30), battery: { percent: 80 }, status: { status: 'normal', bolusing: false, suspended: false } },
      openaps: { iob: { iob: 1 + (k % 7) / 10, basaliob: 0.3, activity: 0.01 + (k % 5) / 500, time: iso(t) },
        suggested: { bg: 120, eventualBG: 110, COB: k % 40, temp: 'absolute', rate: 0.8, duration: 30, reason: 'synthetic', timestamp: iso(t), predBGs: { IOB: pred(130), ZT: pred(120) } },
        ...(k % 3 === 0 && t <= now - 2 * HOUR && t >= now - 5 * HOUR ? { enacted: { bg: 120, rate: 0.8, duration: 30, received: true, timestamp: iso(t), COB: k % 40, predBGs: { IOB: pred(128) } } } : {}) } });
  }
  for (let t = now - 23 * HOUR; t <= now - 8 * HOUR; t += 5 * MIN) {
    devicestatus.push({ device: 'loop://phone', created_at: iso(t + 1000),
      loop: { name: 'Loop', version: '3.4', timestamp: iso(t + 1000), iob: { iob: 0.7, timestamp: iso(t + 1000) }, cob: { cob: 12, timestamp: iso(t + 1000) },
        predicted: { startDate: iso(t + 1000), values: pred(140) }, enacted: { rate: 0.5, duration: 30, timestamp: iso(t + 1000), received: true, bolusVolume: 0 } },
      pump: { clock: iso(t + 1000), pumpID: 'synthetic', reservoir: 90, battery: { percent: 60 }, suspended: false, bolusing: false },
      uploader: { name: 'phone', battery: 77, timestamp: iso(t + 1000) }, override: { active: false, timestamp: iso(t + 1000) },
      radioAdapter: { pumpRSSI: -60, RSSI: -50 } });
  }
  for (let t = now - 25 * HOUR; t <= now; t += 30 * MIN) {
    devicestatus.push({ device: 'xdrip://uploader', created_at: iso(t + 2000), uploaderBattery: 55 });
  }
  devicestatus.push(
    { device: 'connect://pump', created_at: iso(now - 15 * HOUR + 3000), connect: { sensorState: 'ok', calibStatus: 'ok' }, pump: { iob: { bolusiob: 2.1, timestamp: iso(now - 15 * HOUR) }, clock: iso(now - 15 * HOUR) } },
    { device: 'openaps://rig', created_at: iso(now - 12 * HOUR + 4000), pump: { clock: iso(now + 20 * MIN), reservoir: 50 } },
    { device: 'openaps://rig', created_at: iso(now - 13 * HOUR + 4000), openaps: { iob: { iob: 0.4, activity: 0.02, time: iso(now - 13 * HOUR), amount: 3 }, note: { amount: 5 } } },
    { device: 'openaps://rig', created_at: iso(now - 16 * HOUR + 4000), mills: now - 16 * HOUR + 4000, openaps: { iob: { iob: 0.2, activity: 0.01, time: iso(now - 16 * HOUR) }, suggested: { bg: 99 } } },
    { device: 'openaps://rig', created_at: iso(now - 17 * HOUR + 4000), openaps: [{ iob: 1 }] },
    { device: 'odd://date', created_at: 'not a date', uploader: { battery: 9 }, pump: { clock: iso(now - HOUR) } },
    { device: 42, created_at: iso(now - 18 * HOUR + 4000), uploader: { battery: 9 } },
    { created_at: iso(now - 19 * HOUR + 4000), uploader: { battery: 8 }, xdripjs: { state: 6, timestamp: now - 19 * HOUR } },
    { device: 'openaps://rig', created_at: iso(now + 3 * MIN), uploader: { battery: 33 }, openaps: { iob: { iob: 9, activity: 0.09, time: iso(now + 3 * MIN) } } }
  );
  for (const [hours, carbs, insulin] of [[40, 30, 3], [20, 45, 4], [14, 60, 6], [9, 25, 2.5], [3, 50, 5], [0.7, 20, 2]]) {
    treatments.push({ eventType: 'Meal Bolus', created_at: iso(now - hours * HOUR), carbs, insulin, enteredBy: 'window-levers' });
  }
  for (let t = now - 30 * HOUR; t <= now; t += 30 * MIN) {
    treatments.push({ eventType: 'Temp Basal', created_at: iso(t + 7000), duration: 30, absolute: 0.6 + ((t / (30 * MIN)) % 5) / 10, enteredBy: 'window-levers' });
  }
  treatments.push({ eventType: 'Site Change', created_at: iso(now - 30 * HOUR), enteredBy: 'window-levers' });
  treatments.push({ eventType: 'Sensor Start', created_at: iso(now - 100 * HOUR), enteredBy: 'window-levers', detail: { amount: 5, inner: { amount: '2' } } });
  treatments.push({ eventType: 'Profile Switch', created_at: iso(now - 90 * HOUR), duration: 0, profile: 'Default', enteredBy: 'window-levers', detail: { amount: 7 } });
  const profile = [{ defaultProfile: 'Default', startDate: iso(now - 400 * DAY), mills: now - 400 * DAY, units: 'mg/dl', created_at: iso(now - 400 * DAY),
    store: { Default: { dia: 4, carbratio: [{ time: '00:00', value: 10, timeAsSeconds: 0 }], carbs_hr: 30, delay: 20,
      sens: [{ time: '00:00', value: 40, timeAsSeconds: 0 }], timezone: 'UTC', basal: [{ time: '00:00', value: 0.8, timeAsSeconds: 0 }],
      target_low: [{ time: '00:00', value: 100, timeAsSeconds: 0 }], target_high: [{ time: '00:00', value: 120, timeAsSeconds: 0 }], units: 'mg/dl' } } }];
  return { entries, treatments, devicestatus, profile };
}

module.exports = function scenarios ({ root = path.join(__dirname, '../../..'), options = {}, make, after = async () => {} } = {}) {
  const r = rel => require(path.join(root, rel));
  const scope = r('lib/storage/tenant-scope');
  const environment = r('lib/server/tenant-app/environment');
  const clock = r('tests/lib/views-replay/clock');
  const memory = r('tests/lib/resident-window/memory-replay');
  const { TIMELINES } = r('tests/lib/views-replay/timelines');
  const factory = make || r('lib/data/tenant-projection-evaluator');
  const ENVS = {
    loop: (thresholds = THRESHOLDS) => environment({ settings: { enable: LOOP, thresholds } }),
    defaults: (thresholds = THRESHOLDS) => environment({ settings: { thresholds } })
  };
  const base = { language: r('lib/language')(), includeFrame: true, maxRows: 10000, maxBytes: 8388608,
    connection: { async query () { throw new Error('No SQL: the views read in process'); } } };
  const component = (replay, env, dbstats = async () => ({})) => factory({ tenant: TENANT, replay, env, dbstats, ...base, ...options });

  // Runs body(step) with the multitenant mode and the pinned clock; returns [{ label, text }].
  async function run (body) {
    const previous = scope.getTenancyMode();
    scope.setTenancyMode('multi'); clock.install();
    const out = [];
    const step = async (label, at, fn, wall = at) => {
      clock.pin(wall);
      const result = await scope.withTenant(TENANT, () => fn(at));
      await after(result, label);
      out.push({ label, text: JSON.stringify(result) });
    };
    try { await body(step); } finally { clock.uninstall(); scope.setTenancyMode(previous); }
    return out;
  }

  async function loopingDay (envName, { cold = false } = {}) {
    const env = ENVS[envName]();
    const state = { at: NOW, docs: history(NOW) };
    const rowsOf = docs => ['entries', 'treatments', 'devicestatus', 'profile'].flatMap(domain =>
      docs[domain].map((doc, i) => ({ domain, document: { ...doc, _id: doc._id || domain + '-' + String(i).padStart(5, '0') } })));
    const replay = { level: true, async reconcile () { throw new Error('A level component reads its window'); },
      async window () {
        return { checkpoint: state.at - 1000, progress: 'level-window', signature: { stamp: state.at - 1000, deleted: 0 }, generation: '3',
          policy: {}, expiresAt: state.at + HOUR, rows: copy(rowsOf(state.docs)) };
      } };
    const subject = component(replay, env, async () => ({ dataSize: 123456, indexSize: 7890, fileSize: 135000 }));
    return run(async step => {
      const at = (label, ms, fn) => step(label, ms, t => { if (cold && label.startsWith('acquisition') && label !== 'acquisition') subject.evict(); return fn(t); });
      try {
        await at('acquisition', NOW, t => subject.evaluate({ at: t }));
        await at('time-only', NOW + 61000, t => subject.evaluateTime({ at: t }));
        state.at = NOW + 5 * MIN;
        state.docs.entries.push({ type: 'sgv', sgv: 231, date: state.at - 5000, dateString: iso(state.at - 5000), direction: 'SingleUp', device: 'window-levers' });
        state.docs.devicestatus.push({ device: 'openaps://rig', created_at: iso(state.at - 4000), uploader: { battery: 21 },
          pump: { clock: iso(state.at - 4000), reservoir: 12, battery: { percent: 15 } },
          openaps: { iob: { iob: 2.2, basaliob: 0.4, activity: 0.03, time: iso(state.at - 4000) }, suggested: { bg: 231, eventualBG: 250, COB: 18, timestamp: iso(state.at - 4000) } } });
        await at('acquisition 2', state.at, t => subject.evaluate({ at: t }));
        for (const n of [1, 2, 3]) await at('time-only ' + (n + 1), state.at + n * MIN, t => subject.evaluateTime({ at: t }));
        state.at = NOW + 7 * HOUR;
        await at('time-only after expiry', state.at, t => subject.evaluateTime({ at: t }));
        state.at = NOW + 7 * HOUR + 5 * MIN;
        await at('acquisition 3', state.at, t => subject.evaluate({ at: t }));
      } finally { subject.close(); }
    });
  }

  async function residentDay () {
    const db = memory({ tenant: TENANT, generation: '1', resident: true, checkMs: 86400000 });
    const subject = component(db.replay, ENVS.loop());
    const now = NOW, t0 = now - 30 * HOUR;
    const seed = [];
    for (let n = 0; n <= 30 * 12; n++) seed.push(reading('e-' + n, 100 + (n % 40), t0 + n * 5 * MIN));
    for (let n = 0; n <= 22 * 12; n++) seed.push(status('s-' + n, t0 + n * 5 * MIN, 50 + (n % 30)));
    seed.push(row('treatments', { _id: 't-meal', eventType: 'Meal Bolus', created_at: iso(now - 3 * HOUR), carbs: 30, insulin: 3 }));
    seed.push(row('treatments', { _id: 't-basal', eventType: 'Temp Basal', created_at: iso(now - 2 * HOUR), duration: 60, absolute: 1.1 }));
    db.write(seed, { at: now, exact: false });
    const plan = {
      2: [reading('e-new-1', 131, now + 2 * MIN)],
      4: [status('s-resume', now + 4 * MIN, 77)],
      6: [gone('devicestatus', 's-264')],
      8: [gone('devicestatus', 's-resume')],
      10: [status('s-263', t0 + 263 * 5 * MIN, 12)],
      12: [reading('e-new-1', 90, now + 2 * MIN)],
      14: [gone('devicestatus', 's-263'), gone('devicestatus', 's-262')],
      16: [row('treatments', { _id: 't-meal', eventType: 'Meal Bolus', created_at: iso(now - 3 * HOUR), carbs: 45, insulin: 4.5 })]
    };
    return run(async step => {
      try {
        for (let minute = 0; minute <= 40; minute++) {
          const at = now + minute * MIN;
          if (plan[minute]) db.write(plan[minute], { at });
          const acquire = minute === 0 || !!plan[minute];
          const observed = db.begin();
          await step('minute ' + minute, at, t => acquire ? subject.evaluate({ at: t }) : subject.evaluateTime({ at: t }));
          db.complete(observed);
        }
      } finally { subject.close(); }
    });
  }

  async function mutations (minutes = 1200) {
    const timeline = TIMELINES.quiet();
    let thresholds = THRESHOLDS;
    const db = memory({ tenant: TENANT, generation: '1', resident: true, checkMs: 86400000 });
    const subject = component(db.replay, ENVS.loop(thresholds));
    const uploadedAt = (domain, d) => d._uploadAt != null ? Number(d._uploadAt)
      : domain === 'entries' ? Number(d.date) : Date.parse(d.created_at) || Date.parse(d.startDate) || timeline.start;
    const queue = Object.entries(timeline.records).flatMap(([domain, records]) => records.map((value, i) => {
      const doc = copy(value), at = uploadedAt(domain, doc);
      delete doc._uploadAt;
      doc._id = domain + '-' + i;
      return { at: Number.isFinite(at) ? at : timeline.start, change: row(domain, doc) };
    })).sort((a, b) => a.at - b.at);
    const t0 = timeline.start, m = n => t0 + n * MIN;
    const plan = new Map();
    const on = (minute, changes, how) => plan.set(minute, (plan.get(minute) || []).concat([{ changes, how }]));
    for (let n = 5; n <= 960; n += 5) on(n, () => [status('s-' + n, m(n))]);
    on(200, () => [status('s-195', m(195), 12)]);
    on(232, () => [gone('devicestatus', 's-225')]);
    on(261, () => [gone('devicestatus', 's-260')]);
    on(300, () => [row('treatments', { _id: 't-late-meal', eventType: 'Meal Bolus', created_at: iso(m(300) - 3 * HOUR), carbs: 40, insulin: 4 }),
      row('treatments', { _id: 't-late-basal', eventType: 'Temp Basal', created_at: iso(m(300) - 90 * MIN), duration: 60, absolute: 1.4 })]);
    on(360, () => [row('treatments', { _id: 't-late-meal', eventType: 'Meal Bolus', created_at: iso(m(300) - 3 * HOUR), carbs: 25, insulin: 2.5 })]);
    on(420, () => [gone('treatments', 't-late-meal')]);
    on(440, () => [row('treatments', { _id: 't-site', eventType: 'Site Change', created_at: iso(m(440) - 20 * HOUR) })]);
    on(481, () => [status('s-late', m(481) - 2 * HOUR, 55), reading('e-late', 91, m(481) - 40 * MIN)]);
    on(520, () => [status('s-515', m(430))]);
    on(541, () => [gone('entries', 'e-late'), gone('treatments', 't-site')]);
    on(560, () => [row('profile', { ...copy(timeline.records.profile[0]), _id: 'profile-2', startDate: iso(m(560)), created_at: iso(m(560)) })]);
    on(600, null, 'restore');
    on(700, null, 'settings');
    on(760, null, 'evict');
    on(820, () => [row('devicestatus', { ...status('s-odd', m(820)).doc, created_at: iso(m(820)).replace('.000Z', 'Z') })]);
    on(850, () => [gone('devicestatus', 's-odd')]);
    on(870, () => [row('devicestatus', { ...status('s-unordered', m(870)).doc, mills: 'x' })]);
    on(890, () => [gone('devicestatus', 's-unordered')]);
    return run(async step => {
      try {
        let cursor = 0;
        for (let n = 0; n <= minutes; n++) {
          const at = m(n);
          let changed = n === 0;
          const changes = [];
          while (cursor < queue.length && queue[cursor].at <= at) changes.push(queue[cursor++].change);
          for (const s of plan.get(n) || []) {
            if (s.how === 'restore') {
              db.state.generation = '2'; db.write([gone('devicestatus', 's-590'), status('s-585', m(585), 33)], { at, aware: false });
              db.work.version = String(BigInt(db.work.version || 0) + 1n);
              changed = true;
            } else if (s.how === 'settings') {
              thresholds = { ...THRESHOLDS, bgHigh: 220, bgLow: 65 };
              await scope.withTenant(TENANT, async () => subject.reconfigure({ env: ENVS.loop(thresholds) }));
              changed = true;
            } else if (s.how === 'evict') {
              await scope.withTenant(TENANT, async () => subject.evict());
              changed = true;
            } else changes.push(...s.changes());
          }
          if (changes.length) { db.write(changes, { at, exact: n !== 0 }); changed = true; }
          const observed = db.begin();
          await step('minute ' + n, at, t => changed ? subject.evaluate({ at: t }) : subject.evaluateTime({ at: t }), n >= 1000 && n < 1060 ? at + 90000 : at);
          db.complete(observed);
        }
      } finally { subject.close(); }
    });
  }

  return { loopingDay, residentDay, mutations, TENANT, NOW };
};
module.exports.NOW = NOW;
