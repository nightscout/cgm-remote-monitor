'use strict';

// Representative stored records of every kind the loader and the plugins
// read, and the shapes of an unexpected field type, for the stored-record
// tests (lib/data/stored-record-guard.js). Synthetic values only.

const now = Date.now();

const iso = t => new Date(t).toISOString();
const SHAPES = {
  num: 5, bool: true, nul: null, str: 'x', obj: { a: 1 }, arr: [1], empty: '',
  nonconv: { toString: 5, valueOf: 5 }, deepnonconv: { a: { toString: 5 } }, nested_id: { _id: { toString: 1 } }
};

function sgvs () {
  const out = [];
  for (let i = 0; i < 36; i++) out.push({ _id: 's' + i, mgdl: 120 + i, mills: now - (36 - i) * 300000, device: 'xDrip', direction: 'Flat', type: 'sgv' });
  return out;
}
const T = (eventType, extra) => Object.assign({ _id: 't-' + eventType.replace(/ /g, ''), eventType, created_at: iso(now - 600000), mills: now - 600000, enteredBy: 'synthetic' }, extra);
const TREATMENTS = [
  T('Meal Bolus', { insulin: 1.5, carbs: 20, glucose: 140, glucoseType: 'Finger', units: 'mg/dl', notes: 'n' }),
  T('Temp Basal', { duration: 30, absolute: 0.5, rate: 0.5, percent: -50 }),
  T('Temporary Target', { duration: 60, targetTop: 110, targetBottom: 100, units: 'mg/dl', reason: 'Eating Soon' }),
  T('Profile Switch', { profile: 'Default', duration: 0, profileJson: JSON.stringify({ dia: 3, basal: [{ time: '00:00', value: 1 }] }), percentage: 100, timeshift: 0 }),
  T('Combo Bolus', { insulin: 1, splitNow: 50, splitExt: 50, duration: 60, relative: 1, enteredinsulin: 2 }),
  T('OpenAPS Offline', { mode: 'DISABLED_LOOP', duration: 5256000, durationInMilliseconds: 315360000000, originalDuration: 0, pumpSerial: 'p1', pumpType: 'X' }),
  T('Site Change', {}), T('Sensor Start', {}), T('Insulin Change', {}), T('Pump Battery Change', {}),
  T('Note', { notes: 'hello' }), T('BG Check', { glucose: 5.5, units: 'mmol', glucoseType: 'Finger' }),
  T('Correction Bolus', { insulin: 1, enteredBy: 'openaps://x' }),
  T('Temporary Override', { duration: 60, reason: 'Exercise', correctionRange: [100, 110], insulinNeedsScaleFactor: 0.8 }),
  T('Carb Correction', { carbs: 10, absorptionTime: 180, fat: 5, protein: 5 }),
  T('Announcement', { notes: 'a', isAnnouncement: true }),
  T('Exercise', { duration: 30, notes: 'x' })
];
const D = (extra) => Object.assign({ _id: 'd-' + Object.keys(extra)[0], created_at: iso(now - 60000), mills: now - 60000, device: 'openaps://rig' }, extra);
const pred = [100, 101, 102];
const DEVICESTATUS = [
  D({ uploaderBattery: 60 }),
  D({ uploader: { battery: 60, batteryVoltage: 3900, name: 'phone' } }),
  D({ pump: { clock: iso(now - 60000), battery: { percent: 50, voltage: 1.4, status: 'normal' }, reservoir: 100, reservoir_display_override: '100U', status: { status: 'normal', bolusing: false, suspended: false, timestamp: iso(now - 60000) }, extended: { Version: '3', ActiveProfile: 'Default' } } }),
  D({ openaps: { iob: { iob: 1, basaliob: 0.5, activity: 0.01, time: iso(now - 60000), timestamp: iso(now - 60000) },
    suggested: { bg: 120, temp: 'absolute', rate: 1, duration: 30, reason: 'ISF: 50, CR: 10, Target: 100; ok', timestamp: iso(now - 60000), eventualBG: 110, COB: 10, IOB: 1, predBGs: { IOB: pred, ZT: pred, COB: pred, UAM: pred }, sensitivityRatio: 1, mills: now - 60000 },
    enacted: { bg: 120, rate: 1, duration: 30, received: true, reason: 'r', timestamp: iso(now - 60000), mills: now - 60000, predBGs: { IOB: pred } } , mmtune: { scanDetails: [['916.5', 5, -80]], timestamp: iso(now - 60000), setFreq: 916.5 } } }),
  D({ loop: { timestamp: iso(now - 60000), name: 'Loop', version: '3', iob: { iob: 1, timestamp: iso(now - 60000) }, cob: { cob: 10, timestamp: iso(now - 60000) },
    predicted: { startDate: iso(now - 60000), values: pred }, enacted: { rate: 1, duration: 30, timestamp: iso(now - 60000), received: true, bolusVolume: 0 }, recommendedBolus: 0.5, failureReason: 'f', automaticDoseRecommendation: { tempBasalAdjustment: { rate: 1, duration: 30 }, bolusVolume: 0.1, timestamp: iso(now - 60000) } },
    override: { active: true, name: 'Ex', timestamp: iso(now - 60000), duration: 3600, multiplier: 0.8, currentCorrectionRange: { minValue: 100, maxValue: 110 } } }),
  D({ xdripjs: { state: 6, stateString: 'Ok', stateStringShort: 'Ok', txId: '8x', txStatus: 0, txStatusString: 'OK', txStatusStringShort: 'OK', txActivation: now - 86400000, mode: 'native', timestamp: now - 60000, rssi: -80, unfiltered: 1, filtered: 1, noise: 1, noiseString: 'c', slope: 1, intercept: 1, calType: 'x', lastCalibrationDate: now - 3600000, sessionStart: now - 86400000, batteryTimestamp: now - 60000, voltagea: 300, voltageb: 290, temperature: 30, resistance: 1000 } })
];
const PROFILES = [{ _id: 'p1', defaultProfile: 'Default', startDate: iso(now - 86400000 * 30), created_at: iso(now - 86400000 * 30), mills: now - 86400000 * 30,
  store: { Default: { dia: 3, timezone: 'UTC', units: 'mg/dl', carbs_hr: 20, delay: 20,
    basal: [{ time: '00:00', value: 1, timeAsSeconds: 0 }], carbratio: [{ time: '00:00', value: 10 }], sens: [{ time: '00:00', value: 50 }],
    target_low: [{ time: '00:00', value: 100 }], target_high: [{ time: '00:00', value: 120 }] } } }];

function leaves (obj, path = [], out = []) {
  for (const k of Object.keys(obj)) {
    if (k === '_id') continue;
    const v = obj[k];
    out.push(path.concat(k));
    if (v && typeof v === 'object' && !Array.isArray(v)) leaves(v, path.concat(k), out);
    if (Array.isArray(v) && v.length && typeof v[0] === 'object') leaves(v[0], path.concat(k, '0'), out);
  }
  return out;
}
function setAt (obj, path, value) {
  let o = obj; for (let i = 0; i < path.length - 1; i++) o = o[path[i]]; o[path[path.length - 1]] = value;
}


const clone = v => JSON.parse(JSON.stringify(v));
const cloneShape = v => (v && typeof v === 'object') ? JSON.parse(JSON.stringify(v)) : v;

module.exports = { now, SHAPES, TREATMENTS, DEVICESTATUS, PROFILES, sgvs, leaves, setAt, clone, cloneShape };
