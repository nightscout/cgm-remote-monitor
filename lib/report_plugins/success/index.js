'use strict';

// The Svelte view instance, set in html() and used by report() to push the
// computed weekly quarters into the view. The view renders the whole report in
// Svelte (the quarter grid table); the presenter stays a thin, DOM-free caller
// (REPORTS-concept_DE.md, Abschnitt 4.2 / 9.4).
let viewInstance = null;

const numberFormat = require('../shared/number-format');
const times = require('../../times');
const dateFormat = require('../shared/date-format');

const success = {
  name: 'success'
  , id: 'success'
  , order: 8
  , label: 'Weekly Distribution'
  , pluginType: 'report'
};

function init () {
  return success;
}

module.exports = init;

function dim (n) {
  const a = [];
  for (let i = 0; i < n; i++) {
    a[i] = 0;
  }
  return a;
}

function sum (values) {
  return values.reduce(function (total, value) {
    return total + value;
  }, 0);
}

success.html = function html (client) {
  const translate = client.translate;
  // View ist eine Svelte-5-Komponente (REPORTS-concept_DE.md, Abschnitt 4.2,
  // Migrationsschritt 4), die das Quartals-Raster selbst zeichnet; der Presenter
  // reicht die berechneten Daten über die Instanz nach. Der .svelte-Import wird
  // erst hier aufgelöst, weil nur der Webpack-Build ihn per svelte-loader
  // kompiliert.
  const mountSvelte = require('../../report/svelte-mount');
  const SuccessView = require('./view.svelte').default;
  const node = mountSvelte(SuccessView, {translate: translate});
  viewInstance = node.svelteInstance;
  return node;
};

success.report = function report_success (datastorage, sorteddaystoshow, options) {
  const Nightscout = window.Nightscout;
  const client = Nightscout.client;
  const rounded = numberFormat(client).rounded;
  const format = dateFormat(client);
  const moment = window.moment;
  const profile = client.sbx.data.profile;
  const ss = require('../shared/statistics');

  const low = options.targetLow;
  const high = options.targetHigh;
  const data = datastorage.allstatsrecords;

  const now = Date.now();
  const period = 7 * times.hours(24).msecs;

  let firstDataPoint = data.reduce(function (min, record) {
    return Math.min(min, record.displayTime);
  }, Number.MAX_VALUE);
  if (firstDataPoint < 1390000000000) {
    firstDataPoint = 1390000000000;
  }
  const quarterCount = Math.floor((now - firstDataPoint) / period);

  if (!viewInstance) return;
  if (quarterCount === 0) {
    // insufficent data
    viewInstance.setData({empty: true, rows: []});
    return;
  }

  const averages = {
    percentLow: 0
    , percentInRange: 0
    , percentHigh: 0
    , standardDeviation: 0
    , lowerQuartile: 0
    , upperQuartile: 0
    , average: 0
  };

  const quarters = dim(quarterCount).map(function (blank, n) {
    const starting = new Date(now - (n + 1) * period);
    const ending = new Date(now - n * period);
    return {
      starting: starting
      , ending: ending
      , records: data.filter(function (record) {
        return record.displayTime > starting && record.displayTime <= ending;
      })
    };
  }).filter(function (quarter) {
    return quarter.records.length > 0;
  }).map(function (quarter, ix, all) {
    const bgValues = quarter.records.map(function (record) {
      return record.sgv;
    });
    quarter.standardDeviation = ss.standard_deviation(bgValues);
    quarter.average = bgValues.length > 0 ? (sum(bgValues) / bgValues.length) : 'N/A';
    const quartiles = ss.quantile(bgValues, [0.25, 0.75]) || [null, null];
    quarter.lowerQuartile = quartiles[0];
    quarter.upperQuartile = quartiles[1];
    quarter.numberLow = bgValues.filter(function (bg) {
      return bg < low;
    }).length;
    quarter.numberHigh = bgValues.filter(function (bg) {
      return bg >= high;
    }).length;
    quarter.numberInRange = bgValues.length - (quarter.numberHigh + quarter.numberLow);

    quarter.percentLow = (quarter.numberLow / bgValues.length) * 100;
    quarter.percentInRange = (quarter.numberInRange / bgValues.length) * 100;
    quarter.percentHigh = (quarter.numberHigh / bgValues.length) * 100;

    averages.percentLow += quarter.percentLow / all.length;
    averages.percentInRange += quarter.percentInRange / all.length;
    averages.percentHigh += quarter.percentHigh / all.length;
    averages.lowerQuartile += quarter.lowerQuartile / all.length;
    averages.upperQuartile += quarter.upperQuartile / all.length;
    averages.average += quarter.average / all.length;
    averages.standardDeviation += quarter.standardDeviation / all.length;
    return quarter;
  });

  function lowComparison (current, average, invert) {
    if (current < average * 0.8) {
      return invert ? 'bad' : 'good';
    } else if (current > average * 1.2) {
      return invert ? 'good' : 'bad';
    } else {
      return 'oh';
    }
  }

  function lowQuartileEvaluation (quarter, averages) {
    if (quarter.lowerQuartile < low) {
      return 'bad';
    } else {
      return lowComparison(quarter.lowerQuartile, averages.lowerQuartile);
    }
  }

  function upperQuartileEvaluation (quarter, averages) {
    if (quarter.upperQuartile > high) {
      return 'bad';
    } else {
      return lowComparison(quarter.upperQuartile, averages.upperQuartile);
    }
  }

  const rows = quarters.map(function (quarter) {
    return {
      starting: quarter.starting.getTime()
      , period: format.date(profile.applyTimezone(moment(quarter.starting))) + ' - ' + format.date(profile.applyTimezone(moment(quarter.ending)))
      , cells: [
        { cls: lowComparison(quarter.percentLow, averages.percentLow, false), text: rounded(quarter.percentLow, 1) + ' %' }
        , { cls: lowComparison(quarter.percentInRange, averages.percentInRange, true), text: rounded(quarter.percentInRange, 1) + ' %' }
        , { cls: lowComparison(quarter.percentHigh, averages.percentHigh, true), text: rounded(quarter.percentHigh, 1) + ' %' }
        , { cls: lowComparison(quarter.standardDeviation, averages.standardDeviation), text: rounded(quarter.standardDeviation, 1) }
        , { cls: lowQuartileEvaluation(quarter, averages), text: rounded(quarter.lowerQuartile, 0) }
        , { cls: lowComparison(quarter.average, averages.average), text: rounded(quarter.average, 0) }
        , { cls: upperQuartileEvaluation(quarter, averages), text: rounded(quarter.upperQuartile, 0) }
      ]
    };
  });

  viewInstance.setData({empty: false, rows: rows});
};
