'use strict';

// Thin presenter for the Profiles report. It computes the timeline geometry,
// the per-record profile cards and the optional loop settings into a plain
// data structure and pushes it into the Svelte view (profiles-view.svelte),
// which does all rendering and interaction (REPORTS-concept_DE.md, Abschnitt
// 4.2 / 9.4). The view instance is set in html() and used by report().

const profilesMath = require('./math');
const numberFormat = require('../shared/number-format');
const dateFormat = require('../shared/date-format');

const profiles = {
  name: 'profiles'
  , id: 'profiles'
  , order: 11
  , label: 'Profiles'
  , pluginType: 'report'
};

let viewInstance = null;

function init () {
  return profiles;
}

module.exports = init;

profiles.html = function html (client) {
  const translate = client.translate;
  // The .svelte import is resolved here (not at module require time) because
  // only the webpack build compiles it through svelte-loader.
  const mountSvelte = require('../../report/svelte-mount');
  const ProfilesView = require('./view.svelte').default;
  const formatted = numberFormat(client);

  const node = mountSvelte(ProfilesView, {
    translate: translate
    , fixed: formatted.fixed
    , rounded: formatted.rounded
  });
  viewInstance = node.svelteInstance;
  return node;
};

profiles.report = function report_profiles (datastorage) {
  const Nightscout = window.Nightscout;
  const client = Nightscout.client;
  const fixed = numberFormat(client).fixed;
  const rounded = numberFormat(client).rounded;
  const translate = client.translate;
  const moment = window.moment;
  const profile = client.sbx.data.profile;
  const fmt = dateFormat(client);

  const profileRecords = datastorage.profiles || [];

  const options = profileRecords.map(function (rec, r) {
    return {
      idx: r
      , text: translate('Valid from:') + ' ' + fmt.dateTime(profile.applyTimezone(moment(rec.startDate)))
    };
  });

  const timeline = buildTimeline(profileRecords, {profile: profile, moment: moment, fmt: fmt, translate: translate});
  const records = profileRecords.map(function (rec) {
    return buildRecord(rec, {fixed: fixed, rounded: rounded, translate: translate});
  });

  if (viewInstance) {
    viewInstance.setData({options: options, timeline: timeline, records: records});
  }
};

function hasValue (v) {
  return v !== undefined && v !== null && v !== '';
}

// rounded() always shows the requested decimals ("80.0"); for range endpoints the
// trailing ".0" is unwanted, so strip it while keeping the locale separator.
function trimmed (value, precision, rounded) {
  const n = Number(value);
  if (Number.isFinite(n) && Number.isInteger(n)) return String(n);
  return rounded(n, precision).replace(/\.0+$/, '');
}

function rangeText (range, rounded) {
  if (Array.isArray(range) && range.length === 2) return trimmed(range[0], 1, rounded) + '–' + trimmed(range[1], 1, rounded);
  if (range && typeof range === 'object' && 'minValue' in range) return trimmed(range.minValue, 1, rounded) + '–' + trimmed(range.maxValue, 3, rounded);
  return range;
}

function durationText (seconds, translate) {
  const mins = Math.round(Number(seconds) / 60);
  if (!isFinite(mins)) return seconds;
  return mins >= 60 && mins % 60 === 0 ? (mins / 60) + ' ' + translate('h') : mins + ' min';
}

// Time axis of all database records: each record is valid from its start until the next one starts
function buildTimeline (profileRecords, deps) {
  const profile = deps.profile;
  const moment = deps.moment;
  const fmt = deps.fmt;
  const translate = deps.translate;

  const records = profileRecords.map(function (rec, idx) {
    const m = profile.applyTimezone(moment(rec.startDate));
    return {idx: idx, t: moment(rec.startDate).valueOf(), label: fmt.date(m), full: fmt.dateTime(m)};
  }).filter(function (rec) {
    return isFinite(rec.t);
  }).sort(function (a, b) {
    return a.t - b.t;
  });
  if (!records.length) return {W: 0, H: 0, dayTicks: [], records: []};

  const PX_PER_DAY = 150;
  const DAY = 86400000;
  const L = 20;
  const R = 20;
  const Y = 38;
  const BH = 14;
  const now = Date.now();
  const t0 = records[0].t;
  const t1 = Math.max(now, records[records.length - 1].t);
  const avail = 600; // fall back where the container width is not measurable (jsdom)
  let W = Math.max(Math.ceil((t1 - t0) / DAY * PX_PER_DAY) + L + R, avail);
  const x = function (t) {
    return L + (t - t0) / DAY * PX_PER_DAY;
  };

  // Lanes: a record whose label would overlap the previous one in a row moves to a new row
  const LANE_H = BH + 34;
  const LABEL_CHAR = 6.5;
  const GAP = 10;
  const laneEnds = [];
  records.forEach(function (rec) {
    rec.x0 = x(rec.t);
    const need = rec.x0 + rec.full.length * LABEL_CHAR + GAP;
    let lane = 0;
    while (lane < laneEnds.length && laneEnds[lane] > rec.x0 - 6) lane++;
    laneEnds[lane] = need;
    rec.lane = lane;
  });
  const lanes = laneEnds.length;
  W = Math.max(W, Math.ceil(Math.max.apply(null, laneEnds)) + R);
  const H = Y + lanes * LANE_H - 4;

  // day ticks at local midnight (in the profile's time zone)
  const dayTicks = [];
  const day = profile.applyTimezone(moment(t0)).startOf('day');
  if (day.valueOf() < t0) day.add(1, 'day');
  for (; day.valueOf() <= t1; day.add(1, 'day')) {
    dayTicks.push({x: x(day.valueOf()).toFixed(1), label: fmt.date(day)});
  }

  records.forEach(function (rec, i) {
    const end = i + 1 < records.length ? records[i + 1].t : t1;
    rec.x1 = Math.max(x(end), rec.x0 + 2);
    rec.title = translate('Valid from:') + ' ' + rec.full;
  });

  return {W: W, H: H, dayTicks: dayTicks, records: records};
}

function buildRecord (rec, deps) {
  const active = rec.defaultProfile;
  const cards = [];
  const keys = Object.keys(rec.store || {});
  if (keys.indexOf(active) > 0) {
    keys.splice(keys.indexOf(active), 1);
    keys.unshift(active);
  }
  keys.forEach(function (key) {
    cards.push(buildProfileCard(rec.store[key], key, key === active, deps));
  });
  if (rec.loopSettings && typeof rec.loopSettings === 'object') {
    cards.push(buildLoopCard(rec.loopSettings, deps));
  }
  return {defaultProfile: rec.defaultProfile, cards: cards};
}

function buildProfileCard (record, name, isActive, deps) {
  const rounded = deps.rounded;
  const translate = deps.translate;
  const total = rounded(profilesMath.totalDailyBasal(record.basal), 3);
  const isfUnit = (record.units || 'mg/dL') + '/' + translate('U');
  const subCards = [];

  subCards.push({
    kind: 'stats'
    , title: translate('Profile')
    , tiles: [
      {value: record.units, cls: 'profiles-stat-text', label: translate('Units')}
      , {value: rounded(record.dia, 0), unit: translate('h'), label: translate('DIA')}
      , {value: record.timezone, cls: 'profiles-stat-text', label: translate('Timezone')}
      , {value: rounded(record.carbs_hr, 1), unit: 'g/' + translate('h'), label: translate('Carbs activity / absorption rate')}
      , {value: total, unit: translate('U'), label: translate('Total daily basal')}
    ]
  });

  [
    {
      cls: 'carbratio'
      , title: translate('Insulin to carb ratio (I:C)')
      , unit: 'g/' + translate('U')
      , low: record.carbratio
    }
    , {
      cls: 'isf'
      , title: translate('Insulin Sensitivity Factor (ISF)')
      , unit: isfUnit
      , low: record.sens
    }
    , {
      cls: 'basal'
      , title: translate('Basal rates')
      , unit: translate('U') + '/h'
      , low: record.basal
      , decimals: 2
    }
    , {
      cls: 'target'
      , title: translate('Target BG range')
      , unit: record.units
      , low: record.target_low
      , high: record.target_high
    }
  ].forEach(function (m) {
    subCards.push(buildMetricCard(m.title, m.unit, m.cls, m.low, m.high, m.decimals, deps));
  });

  // subCards.push(buildMetricCard(translate('Target BG range'), record.units, 'target', record.target_low, record.target_high, undefined, deps));

  return {name: name, isActive: isActive, subCards: subCards};
}

function buildMetricCard (title, unit, cls, low, high, decimals, deps) {
  const fixed = deps.fixed;
  const geom = buildGeom(cls, title, unit, low, high);
  const ranges = profilesMath.rangeRows(low, high, decimals, fixed);
  return {kind: 'metric', cls: cls, title: title, unit: unit, ranges: ranges, geom: geom, high: !!high};
}

// Step chart geometry; the view (profiles-step-chart.svelte) draws the SVG from it
function buildGeom (cls, label, unit, basal, high) {
  if (!basal || !basal.length) return null;
  const steps = profilesMath.basalSteps(basal, high);
  const W = 400;
  const H = 180;
  const L = 36;
  const R = 8;
  const T = 18;
  const B = 24;
  const pw = W - L - R;
  const ph = H - T - B;
  let max = Math.max.apply(null, steps.map(function (s) {
    return high ? s.v2 : s.v;
  }));
  max = max > 0 ? Math.ceil(max * 1.2 * 10) / 10 : 1;
  return {W: W, H: H, L: L, T: T, pw: pw, ph: ph, max: max, steps: steps};
}

function buildLoopCard (ls, deps) {
  const rounded = deps.rounded;
  const translate = deps.translate;
  const text = 'profiles-stat-text';
  const tiles = [];
  if (hasValue(ls.dosingEnabled)) tiles.push({value: ls.dosingEnabled ? translate('Yes') : translate('No'), cls: text, label: translate('Dosing enabled')});
  if (hasValue(ls.dosingStrategy)) tiles.push({value: ls.dosingStrategy, cls: text, label: translate('Dosing strategy')});
  if (hasValue(ls.maximumBasalRatePerHour)) tiles.push({value: ls.maximumBasalRatePerHour, unit: translate('U') + '/' + translate('h'), label: translate('Maximum basal rate')});
  if (hasValue(ls.maximumBolus)) tiles.push({value: ls.maximumBolus, unit: translate('U'), label: translate('Maximum bolus')});
  if (hasValue(ls.minimumBGGuard)) tiles.push({value: typeof ls.minimumBGGuard === 'object' ? rangeText(ls.minimumBGGuard, rounded) : ls.minimumBGGuard, label: translate('Minimum BG guard')});
  if (hasValue(ls.preMealTargetRange)) tiles.push({value: rangeText(ls.preMealTargetRange, rounded), label: translate('Pre-meal target range')});
  if (hasValue(ls.bundleIdentifier)) tiles.push({value: ls.bundleIdentifier, cls: text, label: translate('Bundle identifier')});

  const presets = Array.isArray(ls.overridePresets) ? ls.overridePresets : [];
  const presetRows = presets.map(function (row) {
    return {
      name: (row.symbol ? row.symbol + ' ' : '') + (row.name || '')
      , target: hasValue(row.targetRange) ? rangeText(row.targetRange, rounded) : ''
      , duration: hasValue(row.duration) ? durationText(row.duration, translate) : ''
      , needs: hasValue(row.insulinNeedsScaleFactor) ? rounded(row.insulinNeedsScaleFactor * 100, 0) + ' %' : ''
    };
  });

  return {kind: 'loop', tiles: tiles, presetRows: presetRows};
}
