'use strict';

const chartStyle = require('../shared/chart-style');

const dailyStats = {
  name: 'daily-stats'
  , id: 'daily-stats'
  , order: 4
  , label: 'Daily Stats'
  , pluginType: 'report'
};

// The Svelte view instance, set in html() and used by report() to push the
// computed rows and the selected chart style into the view (the table and the
// donut/bar are rendered entirely in Svelte, see daily-stats-view.svelte).
let viewInstance = null;

function init () {
  return dailyStats;
}

module.exports = init;

dailyStats.html = function html (client) {
  const translate = client.translate;
  // View ist eine Svelte-5-Komponente (REPORTS-concept_DE.md, Abschnitt 4.2,
  // Migrationsschritt 4), die Tabelle und Donut/Bar selbst zeichnet; der
  // Presenter reicht die Daten über die Instanz nach. Der Chart-Style-Umschalter
  // wird als vorgefertigtes HTML übergeben. Der .svelte-Import wird erst hier
  // (nicht beim Modul-Require) aufgelöst, weil nur der Webpack-Build ihn per
  // svelte-loader kompiliert.
  const mountSvelte = require('../../report/svelte-mount');
  const DailyStatsView = require('./view.svelte').default;

  const node = mountSvelte(DailyStatsView, {
    translate: translate
    , chartStyle: chartStyle.html('daily-stats', translate)
  });
  viewInstance = node.svelteInstance;
  return node;
};

dailyStats.report = function report_daily_stats (datastorage, sorteddaystoshow, options) {
  const Nightscout = window.Nightscout;
  const translate = Nightscout.client.translate;

  const ss = require('../shared/statistics');

  let selectedStyle = chartStyle.bind('daily-stats', function (style) {
    selectedStyle = style;
    if (viewInstance) {
      viewInstance.setStyle(style);
    }
  });

  const rows = [];

  sorteddaystoshow.forEach(function(day) {
    const daysRecords = datastorage[day].statsrecords;

    if (daysRecords.length === 0) {
      rows.push({noData: true, date: day});
      return;
    }

    let maxForDay = daysRecords[0].sgv;
    let minForDay = daysRecords[0].sgv
    let sum = 0;
    let sumMgdl = 0;

    let stats = daysRecords.reduce(function (out, record) {
      // record.sgv = parseFloat(record.sgv);
      if (record.sgv < options.targetLow) {
        out.lows++;
      } else if (record.sgv < options.targetHigh) {
        out.normal++;
      } else {
        out.highs++;
      }
      if (minForDay > record.sgv) {
        minForDay = record.sgv;
      }
      if (maxForDay < record.sgv) {
        maxForDay = record.sgv;
      }
      sum += record.sgv;
      sumMgdl += record.bgValue;
      return out;
    }, {
      lows: 0
      , normal: 0
      , highs: 0
    });
    const average = sum / daysRecords.length;
    // bgValue retains the original mg/dL reading; sgv is rounded in display units.
    const averageMgdl = sumMgdl / daysRecords.length;
    const averageA1cDCCT = (averageMgdl + 46.7) / 28.7;
    const averageA1cIFCC = (averageA1cDCCT - 2.15) * 10.929;

    const bgValues = daysRecords.map(function (r) {
      return r.sgv;
    });
    const quartiles = ss.quantile(bgValues, [0.25, 0.5, 0.75]);

    const lowPct = Math.round((100 * stats.lows) / daysRecords.length);
    const normalPct = Math.round((100 * stats.normal) / daysRecords.length);
    const highPct = Math.round((100 * stats.highs) / daysRecords.length);

    rows.push({
      date: day
      , bands: [
        {key: 'low', label: translate('Low'), value: stats.lows, percent: lowPct},
        {key: 'normal', label: translate('In Range'), value: stats.normal, percent: normalPct},
        {key: 'high', label: translate('High'), value: stats.highs, percent: highPct}
      ]
      , lowPct: lowPct
      , normalPct: normalPct
      , highPct: highPct
      , readings: daysRecords.length
      , min: minForDay
      , max: maxForDay
      , avg: average
      , stDev: ss.standard_deviation(bgValues)
      , q25: quartiles[0]
      , median: quartiles[1]
      , q75: quartiles[2]
      , a1cDCCT: averageA1cDCCT
      , a1cIFCC: averageA1cIFCC
    });
  });

  if (viewInstance) {
    viewInstance.setStats(rows);
    viewInstance.setStyle(selectedStyle);
  }
};
