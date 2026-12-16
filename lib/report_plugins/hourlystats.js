'use strict';

const hourlystats = {
  name: 'hourlystats'
  , label: 'Hourly stats'
  , pluginType: 'report'
};

// The Svelte view instance, set in html() and used by report() to push the
// computed per-hour rows and the basal adjustments into the view (the box plot,
// the data table and the basal are rendered entirely in Svelte, see
// hourlystats-view.svelte). The presenter stays a thin, DOM-free caller
let viewInstance = null;

function init () {
  return hourlystats;
}

module.exports = init;

hourlystats.html = function html (client) {
  const numberFormat = require('../report/number-format');
  const mountSvelte = require('../report/svelte-mount');
  const HourlyStatsView = require('../report/hourlystats-view.svelte').default;

  const node = mountSvelte(HourlyStatsView, {
    translate: client.translate
    , format: numberFormat(client)
  });
  viewInstance = node.svelteInstance;
  return node;
};

hourlystats.report = function report_hourly_stats (datastorage, sorteddaystoshow, options) {
  const statistics = require('../report/statistics');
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
  // model stays pure in lib/report/basal-adjustments.js; the view draws it).
  const calculateBasal = require('../report/basal-adjustments').prepare(profile, datastorage, moment).calculate;
  const basal = {
    rows: sorteddaystoshow.map(day => ({day: day, stats: calculateBasal(day)}))
    , hasTempBasals: (datastorage.tempbasalTreatments || []).length > 0
    , localeDate: localeDate
  };

  if (viewInstance) {
    viewInstance.setStats(rows, {units: options.units, targetLow: options.targetLow, targetHigh: options.targetHigh});
    viewInstance.setBasal(basal);
  }
};
