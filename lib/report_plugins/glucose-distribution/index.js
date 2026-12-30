'use strict';

// The Svelte view instance, set in html() and used by report() to push the
// computed data into the view. The view renders the whole report in Svelte
// (controls, tables, overview chart and pentagon); the presenter stays a thin,
// DOM-free caller (REPORTS-concept_DE.md, Abschnitt 4.2).
let viewInstance = null;
let lastArgs = null;

const chartStyleModule = require('../shared/chart-style');
const storage = require('../../client/storage').localStorage;

const glucoseDistribution = {
  name: 'glucose-distribution'
  , id: 'glucose-distribution'
  , order: 5
  , label: 'Distribution'
  , pluginType: 'report'
};

function init () {
  return glucoseDistribution;
}

module.exports = init;

// Band colours are data; pick whichever of white or near-black text reads better on them (WCAG contrast).
function relativeLuminance (hex) {
  const channels = [1, 3, 5].map(function (i) {
    const value = parseInt(hex.slice(i, i + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function readableTextColor (background) {
  const light = relativeLuminance(background) + 0.05;
  const onWhite = 1.05 / light;
  const onDark = light / (relativeLuminance('#15191e') + 0.05);
  return onWhite >= onDark ? '#ffffff' : '#15191e';
}

function defineBands (rangeMode, options, bgNum) {
  if (rangeMode === 'custom') {
    return [
      { key: 'Low', label: 'Low', exp: ' (<' + options.targetLow + ')', color: '#ff5959', filter: function (r) { return r.sgv > 0 && r.sgv < options.targetLow; } }
      , { key: 'Normal', label: 'In Range', exp: '', color: '#4caf50', filter: function (r) { return r.sgv >= options.targetLow && r.sgv < options.targetHigh; } }
      , { key: 'High', label: 'High', exp: ' (>=' + options.targetHigh + ')', color: '#ffe358', filter: function (r) { return r.sgv >= options.targetHigh; } }
    ];
  } else if (rangeMode === 'tight') {
    return [
      { key: 'VeryLow', label: 'Very Low', exp: ' (<' + bgNum(54) + ')', color: '#b71c1c', filter: function (r) { return r.bgValue < 54; } }
      , { key: 'Low', label: 'Low', exp: ' (' + bgNum(54) + '–' + bgNum(69) + ')', color: '#ff5959', filter: function (r) { return r.bgValue >= 54 && r.bgValue < 70; } }
      , { key: 'InTightRange', label: 'In Tight Range', exp: ' (' + bgNum(70) + '–' + bgNum(140) + ')', color: '#4caf50', filter: function (r) { return r.bgValue >= 70 && r.bgValue <= 140; } }
      , { key: 'InRange', label: 'In Range', exp: ' (' + bgNum(141) + '–' + bgNum(180) + ')', color: '#2e7d32', filter: function (r) { return r.bgValue > 140 && r.bgValue <= 180; } }
      , { key: 'High', label: 'High', exp: ' (' + bgNum(181) + '–' + bgNum(250) + ')', color: '#ffe358', filter: function (r) { return r.bgValue > 180 && r.bgValue <= 250; } }
      , { key: 'VeryHigh', label: 'Very High', exp: ' (>' + bgNum(250) + ')', color: '#ffb74d', filter: function (r) { return r.bgValue > 250; } }
    ];
  } else if (rangeMode === 'tinr') {
    return [
      { key: 'VeryLow', label: 'Very Low', exp: ' (<' + bgNum(54) + ')', color: '#b71c1c', filter: function (r) { return r.bgValue < 54; } }
      , { key: 'Low', label: 'Low', exp: ' (' + bgNum(54) + '–' + bgNum(62) + ')', color: '#ff5959', filter: function (r) { return r.bgValue >= 54 && r.bgValue < 63; } }
      , { key: 'InNormalRange', label: 'In Normal Range', exp: ' (' + bgNum(63) + '–' + bgNum(140) + ')', color: '#4caf50', filter: function (r) { return r.bgValue >= 63 && r.bgValue <= 140; } }
      , { key: 'InRange', label: 'In Range', exp: ' (' + bgNum(141) + '–' + bgNum(180) + ')', color: '#2e7d32', filter: function (r) { return r.bgValue > 140 && r.bgValue <= 180; } }
      , { key: 'High', label: 'High', exp: ' (' + bgNum(181) + '–' + bgNum(250) + ')', color: '#ffe358', filter: function (r) { return r.bgValue > 180 && r.bgValue <= 250; } }
      , { key: 'VeryHigh', label: 'Very High', exp: ' (>' + bgNum(250) + ')', color: '#ffb74d', filter: function (r) { return r.bgValue > 250; } }
    ];
  }
  return [
    { key: 'VeryLow', label: 'Very Low', exp: ' (<' + bgNum(54) + ')', color: '#b71c1c', filter: function (r) { return r.bgValue < 54; } }
    , { key: 'Low', label: 'Low', exp: ' (' + bgNum(54) + '–' + bgNum(69) + ')', color: '#ff5959', filter: function (r) { return r.bgValue >= 54 && r.bgValue < 70; } }
    , { key: 'InRange', label: 'In Range', exp: ' (' + bgNum(70) + '–' + bgNum(180) + ')', color: '#4caf50', filter: function (r) { return r.bgValue >= 70 && r.bgValue <= 180; } }
    , { key: 'High', label: 'High', exp: ' (' + bgNum(181) + '–' + bgNum(250) + ')', color: '#ffe358', filter: function (r) { return r.bgValue > 180 && r.bgValue <= 250; } }
    , { key: 'VeryHigh', label: 'Very High', exp: ' (>' + bgNum(250) + ')', color: '#ffb74d', filter: function (r) { return r.bgValue > 250; } }
  ];
}

function buildPentagon (records, days, profile, moment, allHours, displayUnits, translate, client) {
  const fixed = require('../shared/number-format')(client).fixed;
  if (!allHours) {
    return { allHours: false };
  }
  const agp = require('../shared/agp-data');
  const model = require('./pentagon');
  const prepared = agp.prepare(records || [], days || [], profile, moment, {preserveSimultaneous: true});
  const result = model.calculate(prepared, profile);
  const coverageNote = (result.reason === 'ambiguous' || result.reason === 'conflicting')
    ? translate('CGM coverage is uncertain')
    : translate('CGM coverage of elapsed time') + ': ' + fixed(result.coverage, 1) + '%';
  const note = coverageNote + ' · ' + result.count + ' ' + translate('readings') + ' · ' + result.days + ' ' + translate(result.days === 1 ? 'day' : 'days');
  if (!result.available) {
    const message = result.reason === 'empty' ? 'No glucose readings in the selected period.'
      : result.reason === 'coverage' ? 'At least 70% CGM coverage is required to show the pentagon.'
        : result.reason === 'duration' ? 'At least 16 hours 48 minutes of CGM observations are required to estimate a daily pentagon.'
          : result.reason === 'ambiguous' ? 'Closely spaced readings could be overlapping uploads or missing data. The pentagon cannot be calculated reliably for this period.'
            : result.reason === 'conflicting' ? 'Conflicting glucose readings have the same timestamp. The pentagon cannot be calculated reliably for this period.'
              : 'The glucose pentagon could not be calculated.';
    return { allHours: true, note: note, message: translate(message), available: false };
  }
  const mmol = String(displayUnits).toLowerCase().startsWith('mmol');
  const unit = mmol ? 'mmol/L' : 'mg/dL';
  const convert = value => mmol ? value / require('../../constants').MMOL_TO_MGDL : value;
  const fmtGlucose = value => mmol ? fixed(convert(value), 1) : fixed(value, 0);
  const names = ['Time out of range', 'Glucose variability', 'Low glucose intensity', 'High glucose intensity', 'Mean glucose'].map(name => translate(name));
  const intensityUnit = '× ' + Number(1000).toLocaleString() + ' ' + unit + '·min²';
  const values = [
    { value: fixed(result.values[0], 0), sep: ' ', unit: translate('min/day') }
    , { value: fixed(result.values[1], 1), sep: '', unit: '%' }
    , { value: fixed(convert(result.values[2] / 1000), 2), sep: ' ', unit: intensityUnit }
    , { value: fixed(convert(result.values[3] / 1000), 2), sep: ' ', unit: intensityUnit }
    , { value: fmtGlucose(result.values[4]), sep: ' ', unit: unit }
  ];
  const overflow = [];
  result.axes.forEach(function (value, index) { if (value > 76) overflow.push(index); });
  return {
    allHours: true, note: note, available: true
    , score: 'PGR: ' + fixed(result.score, 2)
    , names: names
    , values: values
    , axes: result.axes
    , reference: result.reference
    , overflow: overflow
    , thresholdText: fmtGlucose(70) + '–' + fmtGlucose(180)
    , thresholdUnit: unit
    , studyUrl: 'https://doi.org/10.1177/1932296817718561'
  };
}

glucoseDistribution.html = function html (client) {
  const translate = client.translate;
  // View ist eine Svelte-5-Komponente (REPORTS-concept_DE.md, Abschnitt 4.2,
  // Migrationsschritt 4); sie zeichnet den gesamten Bericht. Der .svelte-Import
  // wird erst hier aufgelöst, weil nur der Webpack-Build ihn per svelte-loader
  // kompiliert. Die onChange-Meldung stösst eine Neuberechnung an.
  const mountSvelte = require('../../report/svelte-mount');
  const GlucoDistributionView = require('./view.svelte').default;
  const node = mountSvelte(GlucoDistributionView, {
    translate: translate
    , units: client.settings && client.settings.units
    , onChange: function () {
        if (!viewInstance) return;
        const state = viewInstance.getControlState();
        // Browser storage can be unavailable or full; the current view still switches.
        try { storage.set('reportChartStyle_glucose-distribution', state.selectedStyle); } catch { /* use the current selection */ }
        if (lastArgs) glucoseDistribution.report(lastArgs[0], lastArgs[1], lastArgs[2]);
      }
  });
  viewInstance = node.svelteInstance;
  viewInstance.setStyle(chartStyleModule.savedStyle('glucose-distribution'))
  return node;
};

glucoseDistribution.report = function report_glucose_distribution (datastorage, sorteddaystoshow, options) {
  lastArgs = [datastorage, sorteddaystoshow, options];
  const Nightscout = window.Nightscout;
  const client = Nightscout.client;
  const fixed = require('../shared/number-format')(client).fixed;
  const rounded = require('../shared/number-format')(client).rounded;
  const translate = client.translate;
  const displayUnits = client.settings.units;
  const moment = window.moment;
  const profile = client.sbx.data.profile;
  const ss = require('../shared/statistics');
  const consts = require('../../constants');

  const controls = viewInstance ? viewInstance.getControlState()
    : { selectedStyle: 'bar', rangeMode: 'tir', enabledHours: Array.from({length: 24}, () => true) };

  const enabledHours = controls.enabledHours;
  const rangeMode = controls.rangeMode || 'tir';
  const selectedStyle = controls.selectedStyle === 'pie' ? 'pie' : 'bar';

  function bgNum (mgdl) {
    if (displayUnits === 'mmol') {
      return fixed((mgdl / consts.MMOL_TO_MGDL), 1);
    }
    return '' + mgdl;
  }

  // The pentagon uses raw, observed readings rather than the interpolated
  // distribution graph. It is defined for complete-day selections.
  const pentagon = buildPentagon(datastorage.allpentagonrecords || datastorage.allstatsrecords, sorteddaystoshow,
    profile, moment, enabledHours.every(Boolean), displayUnits, translate, client);

  const bands = defineBands(rangeMode, options, bgNum);

  // Filter data for noise
  // data cleaning pass 0 - remove duplicates and non-sgv entries, sort
  const seen = {};
  let data = datastorage.allstatsrecords.filter(function (item) {
    if (!item.sgv || !item.bgValue || !item.displayTime || item.bgValue < 39) {
      return false;
    }
    const key = item.displayTime.getTime();
    if (seen[key]) { return false; }
    seen[key] = true;
    return true;
  });

  if (data.length === 0) {
    pushData({ empty: true, pentagon: pentagon });
    return;
  }

  data.sort(function (a, b) {
    return a.displayTime.getTime() - b.displayTime.getTime();
  });

  let glucose_data = [];

  // data cleaning pass 1 - add interpolated missing points
  for (let i = 0; i <= data.length - 2; i++) {
    const entry = data[i];
    const nextEntry = data[i + 1];

    const timeDelta = nextEntry.displayTime.getTime() - entry.displayTime.getTime();

    if (timeDelta < 9 * 60 * 1000 || timeDelta > 25 * 60 * 1000) {
      glucose_data.push(entry);
      continue;
    }

    const missingRecords = Math.floor(timeDelta / (5 * 60 * 990)) - 1;

    const timePatch = Math.floor(timeDelta / (missingRecords + 1));
    const bgDelta = (nextEntry.bgValue - entry.bgValue) / (missingRecords + 1);

    glucose_data.push(entry);

    for (let j = 1; j <= missingRecords; j++) {
      const bg = Math.floor(entry.bgValue + bgDelta * j);
      const t = new Date(entry.displayTime.getTime() + j * timePatch);
      glucose_data.push({
        sgv: displayUnits === 'mmol' ? bg / consts.MMOL_TO_MGDL : bg
        , bgValue: bg
        , displayTime: t
      });
    }
  }
  // Need to add the last record, after interpolating between points
  glucose_data.push(data[data.length - 1]);

  // data cleaning pass 2 - replace single jumpy measures with interpolated values
  const glucose_data2 = [glucose_data[0]];
  let prevEntry = glucose_data[0];

  const maxGap = (5 * 60 * 1000) + 10000;

  for (let i = 1; i <= glucose_data.length - 2; i++) {
    const entry = glucose_data[i];
    const nextEntry = glucose_data[i + 1];

    const timeDelta = nextEntry.displayTime.getTime() - entry.displayTime.getTime();
    const timeDelta2 = entry.displayTime.getTime() - prevEntry.displayTime.getTime();

    if (timeDelta > maxGap || timeDelta2 > maxGap) {
      glucose_data2.push(entry);
      prevEntry = entry;
      continue;
    }

    const delta1 = entry.bgValue - prevEntry.bgValue;
    const delta2 = nextEntry.bgValue - entry.bgValue;

    if (delta1 <= 8 && delta2 <= 8) {
      glucose_data2.push(entry);
      prevEntry = entry;
      continue;
    }

    if ((delta1 > 0 && delta2 < 0) || (delta1 < 0 && delta2 > 0)) {
      const d = (nextEntry.bgValue - prevEntry.bgValue) / 2;
      const interpolatedValue = prevEntry.bgValue + d;

      const newEntry = {
        sgv: displayUnits === 'mmol' ? interpolatedValue / consts.MMOL_TO_MGDL : interpolatedValue
        , bgValue: interpolatedValue
        , displayTime: entry.displayTime
      };
      glucose_data2.push(newEntry);
      prevEntry = newEntry;
      continue;
    }

    glucose_data2.push(entry);
    prevEntry = entry;
  }
  // Need to add the last record, after interpolating between points
  if (glucose_data.length > 1) {
    glucose_data2.push(glucose_data[glucose_data.length - 1]);
  }

  data = glucose_data2.filter(function (r) {
    return enabledHours[profile.applyTimezone(moment(r.displayTime)).hour()]
  });

  if (data.length === 0) {
    pushData({ empty: true, pentagon: pentagon });
    return;
  }

  glucose_data = data;
  glucose_data.sort(function (a, b) {
    return a.displayTime.getTime() - b.displayTime.getTime();
  });

  let timeTotal = 0;
  for (let i = 0; i <= glucose_data.length - 2; i++) {
    const entry = glucose_data[i];
    const nextEntry = glucose_data[i + 1];
    const timeDelta = nextEntry.displayTime.getTime() - entry.displayTime.getTime();
    if (timeDelta < maxGap) {
      timeTotal += timeDelta;
    }
  }

  const daysTotal = timeTotal / (1000 * 60 * 60 * 24);

  bands.forEach(function (band) {
    const r = band.result = {};
    r.rangeRecords = glucose_data.filter(band.filter);
    r.rangeRecords.sort(function (a, b) {
      return a.sgv - b.sgv;
    });
    r.localBgs = r.rangeRecords.map(function (record) {
      return record.sgv;
    }).filter(function (bg) {
      return !!bg;
    });
    r.midpoint = Math.floor(r.rangeRecords.length / 2);
    // numeric value for calculations and chart geometry, localized text for display
    r.pct = Number((100 * r.rangeRecords.length / data.length).toFixed(1));
    r.readingspct = fixed(r.pct, 1);
    if (r.rangeRecords.length > 0) {
      r.mean = Math.floor(10 * ss.mean(r.localBgs)) / 10;
      r.median = r.rangeRecords[r.midpoint].sgv;
      r.stddev = Math.floor(ss.standard_deviation(r.localBgs) * 10) / 10;
    }
  });

  // make sure we have total 100% - adjust the largest band for rounding errors
  let largestBand = bands[0];
  bands.forEach(function (band) {
    if (band.result.rangeRecords.length > largestBand.result.rangeRecords.length) {
      largestBand = band;
    }
  });
  let pctOthers = 0;
  bands.forEach(function (band) {
    if (band !== largestBand) {
      pctOthers += band.result.pct;
    }
  });
  largestBand.result.pct = Number((100 - pctOthers).toFixed(1));
  largestBand.result.readingspct = fixed(largestBand.result.pct, 1);

  const distRows = bands.slice().reverse().map(function (band) {
    const r = band.result;
    return {
      label: translate(band.label) + band.exp
      , color: band.color
      , textColor: readableTextColor(band.color)
      , readingspct: r.readingspct
      , count: r.rangeRecords.length
      , available: r.rangeRecords.length > 0
      , mean: r.rangeRecords.length > 0 ? fixed(r.mean, 1) : null
      , median: r.rangeRecords.length > 0 ? fixed(r.median, 1) : null
      , stddev: r.rangeRecords.length > 0 ? fixed(r.stddev, 1) : null
    };
  });

  const localBgs = glucose_data.map(function (r) { return r.sgv; }).filter(function (bg) { return !!bg; });
  const mgDlBgs = glucose_data.map(function (r) { return r.bgValue; }).filter(function (bg) { return !!bg; });
  const overall = glucose_data.length > 0 ? {
    alt: distRows.length % 2 === 1
    , count: glucose_data.length
    , mean: fixed(Math.round(10 * ss.mean(localBgs)) / 10, 1)
    , median: fixed(Math.round(10 * ss.quantile(localBgs, 0.5)) / 10, 1)
    , stddev: fixed(Math.round(ss.standard_deviation(localBgs) * 10) / 10, 1)
    , a1c: fixed(Math.round(10 * (ss.mean(mgDlBgs) + 46.7) / 28.7) / 10, 1) + '%<sub>DCCT</sub> | '
      + Math.round(((ss.mean(mgDlBgs) + 46.7) / 28.7 - 2.15) * 10.929) + '<sub>IFCC</sub>'
  } : null;

  // Key metrics summary strip - always computed from mg/dl values regardless of mode
  const bgValues = glucose_data.map(function (r) { return r.bgValue; });

  function countWhere (test) {
    let count = 0;
    for (let k = 0; k < bgValues.length; k++) {
      if (test(bgValues[k])) {
        count += 1;
      }
    }
    return count;
  }

  function pctDisplay (count) {
    if (bgValues.length === 0) {
      return 'N/A';
    }
    return fixed((100 * count / bgValues.length), 1);
  }

  const tirCount = countWhere(function (bg) { return bg >= 70 && bg <= 180; });
  const titrCount = countWhere(function (bg) { return bg >= 70 && bg <= 140; });
  const tinrCount = countWhere(function (bg) { return bg >= 63 && bg <= 140; });
  const below70Count = countWhere(function (bg) { return bg < 70; });
  const below54Count = countWhere(function (bg) { return bg < 54; });
  const above180Count = countWhere(function (bg) { return bg > 180; });
  const above250Count = countWhere(function (bg) { return bg > 250; });

  let summaryGMI = 'N/A';
  let CV = 'N/A';
  if (bgValues.length > 0) {
    const bgMean = ss.mean(bgValues);
    summaryGMI = fixed((3.31 + 0.02392 * bgMean), 1);
    if (bgMean > 0) {
      CV = fixed((100 * ss.standard_deviation(bgValues) / bgMean), 1);
    }
  }

  const summary = [
    { label: translate('Time in Range') + '(' + bgNum(70) + '–' + bgNum(180) + ')', value: pctDisplay(tirCount), unit: '%' }
    , { label: translate('Time in Tight Range') + '(' + bgNum(70) + '–' + bgNum(140) + ')', value: pctDisplay(titrCount), unit: '%' }
    , { label: translate('Time in Normal Range') + '(' + bgNum(63) + '–' + bgNum(140) + ')', value: pctDisplay(tinrCount), unit: '%' }
    , { label: translate('Time Below') + '(<' + bgNum(70) + ')', value: pctDisplay(below70Count), unit: '%' }
    , { label: translate('Time Below') + '(<' + bgNum(54) + ')', value: pctDisplay(below54Count), unit: '%' }
    , { label: translate('Time Above') + '(>' + bgNum(180) + ')', value: pctDisplay(above180Count), unit: '%' }
    , { label: translate('Time Above') + '(>' + bgNum(250) + ')', value: pctDisplay(above250Count), unit: '%' }
    , { label: translate('GMI') + '**', value: summaryGMI, unit: '%' }
    , { label: translate('CV') + '**', value: CV, unit: '%' }
  ];

  // Stability
  const t1 = 6;
  const t2 = 11;
  let t1count = 0;
  let t2count = 0;

  let events = 0;
  let GVITotal = 0;
  let GVIIdeal;
  let GVIIdeal_Time = 0;
  let RMSTotal = 0;
  let usedRecords = 0;
  let glucoseTotal = 0;
  let deltaTotal = 0;

  for (let i = 0; i <= glucose_data.length - 2; i++) {
    const entry = glucose_data[i];
    const nextEntry = glucose_data[i + 1];
    const timeDelta = nextEntry.displayTime.getTime() - entry.displayTime.getTime();

    // Use maxGap constant
    if (timeDelta === 0 || timeDelta > maxGap) {
      continue;
    }

    usedRecords += 1;
    events += 1;

    const delta = Math.abs(nextEntry.bgValue - entry.bgValue);
    deltaTotal += delta;

    if (delta > 0) { // avoid divide by 0 error
      // Are we rising at faster than 5mg/DL/5minutes
      if ((delta / timeDelta) >= (t1 / (1000 * 60 * 5))) {
        t1count += 1;
      }
      // Are we rising at faster than 10mg/DL/5minutes
      if ((delta / timeDelta) >= (t2 / (1000 * 60 * 5))) {
        t2count += 1;
      }
    }

    // Calculate the distance travelled for this time step
    GVITotal += Math.sqrt(Math.pow(timeDelta / (1000 * 60), 2) + Math.pow(delta, 2));

    // Keep track of the number of minutes in this timestep
    GVIIdeal_Time += timeDelta / (1000 * 60);
    glucoseTotal += entry.bgValue;

    if (entry.sgv < options.targetLow) {
      RMSTotal += Math.pow(options.targetLow - entry.sgv, 2);
    }
    if (entry.sgv > options.targetHigh) {
      RMSTotal += Math.pow(entry.sgv - options.targetHigh, 2);
    }
  }

  // Difference between first and last reading
  const GVIDelta = Math.floor(glucose_data[0].bgValue - glucose_data[glucose_data.length - 1].bgValue);

  // Delta for total time considered against total period rise
  GVIIdeal = Math.sqrt(Math.pow(GVIIdeal_Time, 2) + Math.pow(GVIDelta, 2));

  const GVI = Math.round(GVITotal / GVIIdeal * 100) / 100;

  const glucoseMean = Math.floor(glucoseTotal / usedRecords);
  let inRangePct;
  if (rangeMode === 'custom') {
    inRangePct = bands[1].result.pct; // In Range band from report targets
  } else {
    inRangePct = bgValues.length > 0 ? 100 * tirCount / bgValues.length : 0; // consensus 70-180 mg/dl
  }
  const tirMultiplier = inRangePct / 100.0;
  const PGS = Math.round(GVI * glucoseMean * (1 - tirMultiplier) * 100) / 100;

  let TDC = deltaTotal / daysTotal;
  let TDCHourly = TDC / 24.0;

  const RMS = Math.sqrt(RMSTotal / events);

  const gmiMeanGlucose = ss.mean(mgDlBgs);
  const GMI = fixed(Math.round(10 * (3.31 + 0.02392 * gmiMeanGlucose)) / 10, 1);
  const revisedGMI = fixed(Math.round(10 * (2.879 + 0.023 * gmiMeanGlucose)) / 10, 1);

  const timeInT1 = fixed(Math.round(100 * t1count / events), 1);
  const timeInT2 = fixed(Math.round(100 * t2count / events), 1);

  let unitString = ' mg/dl';
  if (displayUnits === 'mmol') {
    TDC = TDC / consts.MMOL_TO_MGDL;
    TDCHourly = TDCHourly / consts.MMOL_TO_MGDL;
    unitString = ' mmol/L';
  }

  const rounded2 = value => rounded(value, 2);
  const t1exp = displayUnits === 'mmol' ? '>' + rounded2(0.27) + ' mmol/l/5m' : '>5 mg/dl/5m';
  const t2exp = displayUnits === 'mmol' ? '>' + rounded2(0.55) + ' mmol/l/5m' : '>10 mg/dl/5m';
  const unit = unitString.trim();

  // Same tile design as the "Glucose Statistics" card of the AGP report
  const stability = [
    { value: rounded2(TDC), unit: unit, label: translate('Mean Total Daily Change') }
    , { value: timeInT1, unit: '%', label: translate('Time in fluctuation'), hint: t1exp }
    , { value: timeInT2, unit: '%', label: translate('Time in rapid fluctuation'), hint: t2exp }
    , { value: rounded2(TDCHourly), unit: unit, label: translate('Mean Hourly Change') }
    , { value: rounded2(GVI), unit: '', label: 'GVI' }
    , { value: rounded2(PGS), unit: '', label: 'PGS' }
    , { value: rounded2(RMS), unit: unit, label: 'Out of Range RMS' }
    , { value: GMI, unit: '%', label: 'GMI' }
    , { value: revisedGMI, unit: '%', label: 'Revised GMI' }
  ];

  // Overview chart: the bar keeps high glucose at the top, the donut uses the natural order.
  let overviewBands;
  if (selectedStyle === 'pie') {
    overviewBands = bands.map(function (band) {
      return { label: translate(band.label) + band.exp, color: band.color, value: band.result.pct, share: band.result.pct, percent: band.result.readingspct };
    });
  } else {
    overviewBands = bands.slice().reverse().map(function (band) {
      const pct = isNaN(band.result.pct) ? 0 : band.result.pct;
      return {
        flex: pct + ' 1 0'
        , color: band.color
        , textColor: readableTextColor(band.color)
        , title: translate(band.label) + band.exp + ': ' + band.result.readingspct + '%'
        , percent: band.result.readingspct + '%'
        , showLabel: pct >= 5
      };
    });
  }

  pushData({
    empty: false
    , summary: summary
    , distRows: distRows
    , overall: overall
    , stability: stability
    , overviewBands: overviewBands
    , pentagon: pentagon
  });
};

function pushData (data) {
  if (viewInstance) {
    viewInstance.setData(data);
  }
}
