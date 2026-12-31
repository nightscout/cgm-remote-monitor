'use strict';
const numberFormat = require('../shared/number-format');
const consts = require('../../constants');

const agp = {
  name: 'agp'
  , id: 'agp'
  , order: 1
  , label: 'Statistics Summary'
  , pluginType: 'report'
};

// The Svelte view instance, set in html() and used by report() to push the
// computed statistics, TIR bands, AGP percentiles and daily traces into the
// view (REPORTS-concept_DE.md, Abschnitt 9.4). The view renders the whole
// report (cards, stats, TIR, SVG charts) so the presenter stays DOM-free.
let viewInstance = null;

function init () {
  return agp;
}

module.exports = init;

agp.html = function html (client) {
  const mountSvelte = require('../../report/svelte-mount');
  const AgpView = require('./view.svelte').default;
  const node = mountSvelte(AgpView, {
    translate: client.translate
    , fixed: numberFormat(client).fixed
  });
  viewInstance = node.svelteInstance;
  return node;
};

agp.report = function report_agp (datastorage, sorteddaystoshow, options) {
  if (!viewInstance) { return; }

  const client = window.Nightscout.client;
  const fixed = numberFormat(client).fixed;
  const translate = client.translate;
  const ss = require('../shared/statistics');
  const d3 = require('../../d3.mjs');
  const dateFormat = require('../shared/date-format');
  const profile = client.sbx.data.profile;
  const model = require('../shared/agp-data');
  const prepared = model.prepare(datastorage.allstatsrecords || [], sorteddaystoshow, profile, window.moment);
  const data = prepared.data;
  const days = prepared.days;

  const displayUnits = options.units || client.settings.units;
  const isMmol = displayUnits === 'mmol';

  function toDisplay (mgdl) {
    return isMmol ? mgdl / consts.MMOL_TO_MGDL : mgdl;
  }
  function fmtDisplay (mgdl) {
    const v = toDisplay(mgdl);
    return isMmol ? fixed(v, 1) : String(Math.round(v));
  }

  const empty = data.length === 0;
  const stats = [];
  const tir = {bands: []};
  let chart = null;
  let daily = null;
  let caption = '';

  if (!empty) {
    // ---- core statistics (mg/dL based, unit-independent) ----
    const bgValues = data.map(function (r) { return r.bgValue; });
    const meanMgdl = ss.mean(bgValues);
    const sdMgdl = bgValues.length > 1 ? ss.standard_deviation(bgValues) : 0;
    const gmiPct = 3.31 + 0.02392 * meanMgdl;
    const gmiMmolMol = (gmiPct - 2.152) * 10.929;
    const cv = meanMgdl > 0 ? (sdMgdl / meanMgdl) * 100 : 0;
    const countDays = days.length;
    const pctActive = prepared.pctActive;

    stats.push({value: fmtDisplay(meanMgdl), unit: isMmol ? 'mmol/L' : 'mg/dL', label: translate('Average Glucose')});
    stats.push({value: fixed(gmiPct, 1), unit: '%', label: translate('Glucose Management Indicator (GMI)'), hint: fixed(gmiMmolMol, 1) + ' mmol/mol'});
    stats.push({value: fixed(cv, 1), unit: '%', label: translate('Glucose Variability (CV)'), hint: translate('Target') + ': ≤ 36%'});
    stats.push({value: fmtDisplay(sdMgdl), unit: isMmol ? 'mmol/L' : 'mg/dL', label: translate('Standard Deviation')});
    stats.push({value: String(countDays), unit: translate('days'), label: translate('Days of data')});
    stats.push({value: String(data.length), unit: '', label: translate('Number of readings'), hint: fixed(pctActive, 1) + '% ' + translate('CGM active')});

    // ---- Time in Ranges (mg/dL classification on bgValue, consensus targets) ----
    const bands = [
      {key: 'vhigh', name: translate('Very High'), range: '> ' + fmtDisplay(250), test: function (b) { return b > 250; }}
      , {key: 'high', name: translate('High'), range: fmtDisplay(181) + '–' + fmtDisplay(250), test: function (b) { return b > 180 && b <= 250; }}
      , {key: 'target', name: translate('Target Range'), range: fmtDisplay(70) + '–' + fmtDisplay(180), target: true, test: function (b) { return b >= 70 && b <= 180; }}
      , {key: 'low', name: translate('Low'), range: fmtDisplay(54) + '–' + fmtDisplay(69), test: function (b) { return b >= 54 && b < 70; }}
      , {key: 'vlow', name: translate('Very Low'), range: '< ' + fmtDisplay(54), test: function (b) { return b < 54; }}
    ];
    bands.forEach(function (band) {
      let count = 0;
      bgValues.forEach(function (b) { if (band.test(b)) { count += 1; } });
      const pct = (count / bgValues.length) * 100;
      const minutesPerDay = Math.round((pct / 100) * 24 * 60);
      band.count = count;
      band.pct = pct;
      band.hh = Math.floor(minutesPerDay / 60);
      band.mm = minutesPerDay % 60;
    });
    tir.bands = bands;

    // ---- AGP percentile series (15-minute bins, display units) ----
    const binMinutes = 15;
    const nBins = (24 * 60) / binMinutes;
    const binData = [];
    for (let b = 0; b < nBins; b++) { binData.push([]); }
    data.forEach(function (r) {
      const idx = Math.floor(r.minute / binMinutes);
      if (idx >= 0 && idx < nBins) { binData[idx].push(r.bgValue); }
    });
    const series = {p10: [], p25: [], p50: [], p75: [], p90: []};
    for (let b = 0; b < nBins; b++) {
      const quantiles = ss.quantile(binData[b], [0.10, 0.25, 0.5, 0.75, 0.90]);
      ['p10', 'p25', 'p50', 'p75', 'p90'].forEach(function (key, index) {
        series[key].push({t: b * binMinutes + binMinutes / 2, v: quantiles ? toDisplay(quantiles[index]) : null});
      });
    }
    const targetLow = toDisplay(70);
    const targetHigh = toDisplay(180);
    const p95max = d3.max(series.p90, function (d) { return d.v; }) || 0;
    const yMaxDisplay = Math.max(p95max, targetHigh, toDisplay(350)) * 1.05;
    chart = {series: series, yMaxDisplay: yMaxDisplay, targetLow: targetLow, targetHigh: targetHigh};

    // ---- Daily profiles grid (most recent 28 days, oldest first) ----
    const maxDays = 28;
    const totalDays = days.length;
    const daysToShow = days.slice(-maxDays);
    if (totalDays > daysToShow.length) {
      caption = '(' + translate('showing last') + ' ' + daysToShow.length + ' ' + translate('of') + ' ' + totalDays + ' ' + translate('days') + ')';
    }
    const byDay = {};
    data.forEach(function (r) {
      if (!byDay[r.day]) { byDay[r.day] = []; }
      byDay[r.day].push(r);
    });
    const cells = daysToShow.map(function (dayKey) {
      return {
        dayKey: dayKey
        , label: dateFormat(client).shortDate(profile.parseInTimezone(dayKey))
        , points: model.dailyPoints(byDay[dayKey] || [], toDisplay)
      };
    });
    const dailyYMax = Math.max(targetHigh, toDisplay(300), d3.max(data, function (r) { return toDisplay(r.bgValue); }));
    daily = {cells: cells, yMaxDisplay: dailyYMax, targetLow: targetLow, targetHigh: targetHigh};
  }

  viewInstance.setData({empty: empty, stats: stats, tir: tir, chart: chart, daily: daily, caption: caption, isMmol: isMmol});
};
