'use strict';

const hourlyStats = {
  name: 'hourly-stats'
  , id: 'hourly-stats'
  , order: 6
  , label: 'Hourly stats'
  , pluginType: 'report'
};

// The Svelte view instance, set in html() and used by report() to push the
// computed per-hour rows and the basal adjustments into the view (the box plot,
// the data table and the basal are rendered entirely in Svelte, see
// hourly-stats-view.svelte). The presenter stays a thin, DOM-free caller
let viewInstance = null;

function init () {
  return hourlyStats;
}

module.exports = init;

hourlyStats.html = function html (client) {
  const numberFormat = require('../shared/number-format');
  const mountSvelte = require('../../report/svelte-mount');
  const HourlyStatsView = require('./view.svelte').default;
  const format = numberFormat(client)

  const node = mountSvelte(HourlyStatsView, {
    translate: client.translate,
    format: format,
  });
  viewInstance = node.svelteInstance;
  return node;
};

hourlyStats.report = function report_hourly_stats (datastorage, sortedDaysToShow, options) {
  const statistics = require('../shared/statistics');
  const moment = window.moment;
  const profile = window.Nightscout.client.sbx.data.profile;
  const localeDate = window.Nightscout.report_plugins.utils.localeDate;

  // Pivot the readings by the local hour of the report timezone.
  const byHour = Array.from({length: 24}, () => []);
  const data = datastorage.allstatsrecords.filter(o => !isNaN(o.sgv));
  data.forEach(function (record) {
    const d = profile.applyTimezone(moment(record.displayTime));
    record.sgv = Number(record.sgv);
    byHour[d.hour()].push(record);
  });

  const rows = byHour.map(function (records, hour) {
    const values = records.map(r => r.sgv);
    const count = values.length;
    const quartiles = count ? statistics.quantile(values, [0.25, 0.5, 0.75]) : [0, 0, 0];
    const whiskers = count ? statistics.quantile(values, [0.1, 0.9]) : [0, 0];
    return {
      hour: hour
      , count: count
      , pct: data.length ? Math.floor(100 * count / data.length) : 0
      , avg: count ? Math.floor(values.reduce((o, v) => o + v, 0) / count) : 0
      , min: count ? Math.min.apply(null, values) : 0
      , max: count ? Math.max.apply(null, values) : 0
      , q25: quartiles[0]
      , median: quartiles[1]
      , q75: quartiles[2]
      , stDev: count ? statistics.standard_deviation(values) : 0
      , whiskerLow: count ? Math.max(0, whiskers[0]) : 0
      , whiskerHigh: count ? whiskers[1] : 0
    };
  });

  // Hourly basal adjustments, computed per day for the selected period (the
  // model stays pure in lib/report_plugins/shared/basal-adjustments.js; the view draws it).
  const calculateBasal = require('../shared/basal-adjustments').prepare(profile, datastorage, moment).calculate;
  const basal = {
    rows: sortedDaysToShow.map(day => ({day: day, stats: calculateBasal(day)}))
    , hasTempBasals: (datastorage.tempbasalTreatments || []).length > 0
    , localeDate: localeDate
    , usableDays: 0
    , averageCells: []
  };

  // Average row: one cell per hour, averaging the available days and counting
  // how many of them had a net increase or reduction (model logic, not view).
  basal.usableDays = basal.rows.filter(row => row.stats && row.stats.positive.some(Number.isFinite)).length;
  const totals = Array.from({length: 24}, () => ({
    positive: 0
    , negative: 0
    , count: 0
    , increases: 0
    , reductions: 0
  }));
  basal.rows.forEach(function ({stats}) {
    if (!stats) return;
    for (let hour = 0; hour < 24; hour++) {
      const positive = stats.positive[hour], negative = stats.negative[hour];
      if (!Number.isFinite(positive) || !Number.isFinite(negative)) continue;
      const total = totals[hour], net = positive + negative;
      total.positive += positive;
      total.negative += negative;
      total.count++;
      if (net > 1e-9) total.increases++;
      if (net < -1e-9) total.reductions++;
    }
  });
  basal.averageCells = totals.map(function (total) {
    if (!total.count) return {available: false};
    const positive = total.positive / total.count, negative = total.negative / total.count;
    return {
      available: true
      , net: positive + negative
      , positive: positive
      , negative: negative
      , increases: total.increases
      , reductions: total.reductions
    };
  });

  if (viewInstance) {
    viewInstance.setStats(rows, {units: options.units, targetLow: options.targetLow, targetHigh: options.targetHigh});
    viewInstance.setBasal(basal);
  }
};
