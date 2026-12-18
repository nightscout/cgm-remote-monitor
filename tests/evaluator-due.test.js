'use strict';

// The due instant of a time-only evaluator cycle (lib/data/evaluator-due.js),
// checked against the actual plugins: at the due instant the plugin's output
// differs from one millisecond before it. Synthetic data only.
// covers: lib/data/evaluator-due.js
const assert = require('node:assert/strict');
const { nextDue, timeagoNext, cadencePhase, CADENCE_JITTER_MS } = require('../lib/data/evaluator-due');
const levels = require('../lib/levels');

const MIN = 60000, HOUR = 60 * MIN;
const t0 = Date.UTC(2026, 10, 10, 12);
function environment (enable, settings = {}, extendedSettings = {}) {
  const env = require('../lib/server/tenant-app/environment')({ settings: { enable, ...settings } });
  env.extendedSettings = extendedSettings;
  return env;
}
function evaluate (env, ddataFields, at) {
  const view = require('../lib/data/views')(env, { language: require('../lib/language')(), levels, moment: require('moment-timezone') });
  const ddata = require('../lib/data/ddata')(); ddata.lastUpdated = at; Object.assign(ddata, structuredClone(ddataFields));
  const result = view.evaluateCycle({ now: at, ddata });
  return { result, due: nextDue({ ddata, env, result, at }) };
}
const alarms = result => result.requested.filter(r => r.kind === 'notify').map(r => r.plugin?.name + ':' + r.level).sort().join(',');

describe('evaluator due instants follow the plugins\' time comparisons', function () {
  it('timeago: warn and urgent onsets are the first instants the stale-data alarm changes', function () {
    const env = environment(['bgnow', 'delta', 'direction', 'timeago'], { alarmTimeagoWarn: true, alarmTimeagoWarnMins: 15,
      alarmTimeagoUrgent: true, alarmTimeagoUrgentMins: 30 }, { timeago: { enableAlerts: true } });
    const data = { sgvs: [{ _id: 's', mgdl: 120, mills: t0, type: 'sgv', direction: 'Flat' }] };
    const fresh = evaluate(env, data, t0 + MIN);
    assert.equal(fresh.due.dueAt, t0 + 15 * MIN + 1, 'EV_DUE_TIMEAGO_WARN');
    assert.equal(alarms(evaluate(env, data, fresh.due.dueAt - 1).result), '');
    assert.equal(alarms(evaluate(env, data, fresh.due.dueAt).result), 'timeago:1');
    const warn = evaluate(env, data, t0 + 15 * MIN + 1);
    assert.deepEqual(warn.due.slow, ['alarm-message'], 'an active alarm message changes continuously');
    const urgentAt = t0 + 30 * MIN + 1;
    assert.equal(alarms(evaluate(env, data, urgentAt - 1).result), 'timeago:1');
    assert.equal(alarms(evaluate(env, data, urgentAt).result), 'timeago:2', 'EV_DUE_TIMEAGO_URGENT');
    assert.ok(warn.due.dueAt <= urgentAt);
  });
  it('timeago display: the next instant the "Last received" value or label changes', function () {
    assert.equal(timeagoNext(30 * 1000), 90 * 1000, 'round(1.5) = 2 at 90 s');
    assert.equal(timeagoNext(16 * MIN), 16.5 * MIN);
    assert.equal(timeagoNext(59.6 * MIN), HOUR, 'label changes at one hour');
    assert.equal(timeagoNext(3 * HOUR), 3.5 * HOUR);
    assert.equal(timeagoNext(8 * 24 * HOUR), Infinity, 'constant past a week');
  });
  it('cannula age: a notification only in the 20 minutes after each threshold hour', function () {
    const env = environment(['cage'], {}, { cage: { enableAlerts: true, info: 2, warn: 3, urgent: 4 } });
    const change = { _id: 'c', eventType: 'Site Change', mills: t0, created_at: new Date(t0).toISOString() };
    const data = { treatments: [change], sitechangeTreatments: [change] }; // as ddata.processTreatments lists it
    const before = evaluate(env, data, t0 + HOUR);
    assert.equal(before.due.dueAt, t0 + 2 * HOUR);
    assert.equal(alarms(evaluate(env, data, t0 + 2 * HOUR - 1).result), '');
    assert.equal(alarms(evaluate(env, data, t0 + 2 * HOUR).result), 'cage:0', 'EV_DUE_AGE_THRESHOLD');
    const inside = evaluate(env, data, t0 + 2 * HOUR);
    assert.equal(inside.due.dueAt, t0 + 2 * HOUR + 21 * MIN);
    assert.equal(alarms(evaluate(env, data, inside.due.dueAt - 1).result), 'cage:0');
    assert.equal(alarms(evaluate(env, data, inside.due.dueAt).result), '', 'EV_DUE_AGE_WINDOW_END');
  });
  it('simple alarms: a reading stops alarming ten minutes after it was taken', function () {
    const env = environment(['bgnow', 'delta', 'direction', 'simplealarms'], { alarmUrgentLow: true, alarmLow: true,
      thresholds: { bgHigh: 250, bgTargetTop: 180, bgTargetBottom: 80, bgLow: 55 } });
    const data = { sgvs: [{ _id: 's', mgdl: 45, mills: t0, type: 'sgv', direction: 'Flat' }] };
    const low = evaluate(env, data, t0 + MIN);
    assert.equal(alarms(low.result), 'simplealarms:2');
    assert.equal(low.due.dueAt, t0 + 10 * MIN);
    assert.equal(alarms(evaluate(env, data, t0 + 10 * MIN - 1).result), 'simplealarms:2');
    assert.equal(alarms(evaluate(env, data, t0 + 10 * MIN).result), '', 'EV_DUE_SGV_RECENCY');
  });
  it('the tenant phase moves only cadence-only instants, by less than 30 s; alarm thresholds and raise-capable leaves stay exact', function () {
    // Review R5-EV S1: a pump, loop, openaps or xdripjs row leaving its filter can
    // raise (the plugin picks its latest row by a device timestamp), as can an
    // OpenAPS Offline marker or a Profile Switch leaving.
    const iso = ms => new Date(ms).toISOString();
    const row = (minsAgo, extra) => ({ mills: t0 - minsAgo * MIN + 7 * minsAgo, created_at: iso(t0 - minsAgo * MIN + 7 * minsAgo), ...extra });
    const ddata = {
      sgvs: [{ mills: t0 - 3 * MIN, type: 'sgv', mgdl: 120 }],
      treatments: [row(100, { eventType: 'Note' }), row(200, { eventType: 'OpenAPS Offline', duration: 0 }), row(300, { eventType: 'Profile Switch', profile: 'p' }),
        row(400, { eventType: 'Site Change' })],
      devicestatus: [row(17, { pump: { clock: iso(t0 - 17 * MIN) } }), row(11, { loop: { timestamp: iso(t0 - 11 * MIN) } }),
        row(13, { openaps: {} }), row(43, { xdripjs: {} }), row(23, { uploader: { battery: 50 } }), row(61, {})]
    };
    const env = { settings: { enable: ['timeago', 'pump', 'loop', 'openaps', 'xdripjs', 'upbat', 'cage'], alarmTimeagoWarn: true, alarmTimeagoUrgent: true },
      extendedSettings: { timeago: { enableAlerts: true }, loop: { enableAlerts: true }, openaps: { enableAlerts: true }, cage: { enableAlerts: true }, devicestatus: { days: 2 } } };
    const result = { requested: [], properties: { loop: { lastOkMoment: t0 - 11 * MIN }, openaps: { lastLoopMoment: t0 - 13 * MIN } } };
    const walk = phase => {
      const seen = {};
      for (let at = t0, n = 0; n < 200; n++) {
        const due = nextDue({ ddata, env, result, at, phase });
        if (due.dueAt === null) break;
        (seen[due.reason] = seen[due.reason] || []).push(due.dueAt);
        at = due.dueAt;
      }
      return seen;
    };
    const phase = cadencePhase('11111111-1111-4111-8111-111111111111');
    assert.ok(phase > 0 && phase < CADENCE_JITTER_MS);
    const plain = walk(0), shifted = walk(phase);
    const cadence = ['treatment-window', 'devicestatus-window', 'upbat-recent', 'loop-recent', 'openaps-recent'];
    const exact = ['timeago-warn', 'timeago-urgent', 'timeago-display', 'pump-clock-warn', 'pump-clock-urgent', 'loop-warn', 'loop-urgent', 'openaps-warn', 'openaps-urgent',
      'cage-threshold', 'cage-window-end', 'pump-recent', 'loop-window', 'openaps-window', 'xdripjs-window', 'treatment-window-exact', 'profile-switch-window'];
    for (const why of exact) assert.deepEqual(shifted[why], plain[why], 'EV_DUE_EXACT_UNDER_PHASE ' + why);
    for (const why of cadence) assert.deepEqual(shifted[why], plain[why].map(at => at + phase), 'EV_DUE_CADENCE_PHASE ' + why);
    assert.deepEqual(Object.keys(plain).sort(), [...cadence, ...exact].sort(), 'every reason is exercised');
  });
  it('a quiet tenant with nothing time-dependent has no due instant and no slow timer', function () {
    const env = environment(['bgnow', 'delta', 'direction', 'simplealarms', 'treatmentnotify']);
    const old = { sgvs: [{ _id: 's', mgdl: 120, mills: t0 - 2 * HOUR, type: 'sgv', direction: 'Flat' }] };
    const quiet = evaluate(env, old, t0);
    assert.deepEqual([quiet.due.dueAt, quiet.due.slow], [null, []], 'EV_IDLE_NO_TIMER');
  });
});
