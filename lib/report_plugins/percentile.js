'use strict';

// Thin presenter for the Percentile report (REPORTS-concept_DE.md, Abschnitt
// 2/9.4). It computes the percentile series via the pure model and fills a
// view-model (series + target range + scale top), which is pushed into the
// Svelte view on the mounted instance. The view draws the whole D3 chart and
// owns its responsive layout and CSS.

const numberFormat = require('../report/number-format');
const percentileModel = require('../report/percentile');

const percentile = {
  name: 'percentile'
  , label: 'Percentile Chart'
  , pluginType: 'report'
};

let viewInstance = null;

function init () {
  return percentile;
}

module.exports = init;

percentile.html = function html (client) {
  const translate = client.translate;
  const fixed = numberFormat(client).fixed;
  // The .svelte import is resolved here (not at module require time) because
  // only the webpack build compiles it through svelte-loader.
  const mountSvelte = require('../report/svelte-mount');
  const PercentileView = require('../report/percentile-view.svelte').default;
  const node = mountSvelte(PercentileView, {
    translate: translate
    , format: {fixed: fixed}
  });
  viewInstance = node.svelteInstance;
  return node;
};

percentile.report = function report_percentile (datastorage, sorteddaystoshow, options) {
  const Nightscout = window.Nightscout;
  const client = Nightscout.client;
  const moment = window.moment;
  const profile = client.sbx.data.profile;

  const data = datastorage.allstatsrecords;
  const isMmol = options.units === 'mmol';
  const high = options.targetHigh;
  const low = options.targetLow;

  const series = percentileModel.buildSeries(data, {
    applyTimezone: profile.applyTimezone
    , moment: moment
  });

  const hasData = series.p50.some(function (point) { return point.v !== null; });

  let viewModel = { series: series, high: high, low: low, isMmol: isMmol, hasData: hasData };

  if (hasData) {
    viewModel = {
      series: series
      , high: high
      , low: low
      , isMmol: isMmol
      , hasData: hasData
      , yMax: isMmol ? 22 : 400
    };
  }

  if (viewInstance) {
    viewInstance.setData(viewModel);
  }
};
