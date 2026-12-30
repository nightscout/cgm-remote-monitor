'use strict';

// Thin presenter for the Percentile report (REPORTS-concept_DE.md, Abschnitt
// 2/9.4). It computes the percentile series via the pure model and fills a
// view-model (series + target range + scale top), which is pushed into the
// Svelte view on the mounted instance. The view draws the whole D3 chart and
// owns its responsive layout and CSS.

const numberFormat = require('../shared/number-format');
const percentileModel = require('./percentile');

const percentile = {
  name: 'percentile'
  , id: 'percentile'
  , order: 7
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
  const mountSvelte = require('../../report/svelte-mount');
  const PercentileView = require('./percentile-view.svelte').default;
  const node = mountSvelte(PercentileView, {
    translate: translate
    , format: {fixed: fixed}
  });
  viewInstance = node.svelteInstance;
  return node;
};

percentile.report = function report_percentile (datastorage, sorteddaystoshow, options) {
  if (viewInstance) {
    const data = datastorage.allstatsrecords;
    const series = percentileModel.buildSeries(data, {
      applyTimezone: window.Nightscout.client.sbx.data.profile.applyTimezone,
      moment: window.moment
    });

    const isMmol= options.units === 'mmol';
    let viewModel = {
      series: series
      , high: options.targetHigh
      , low: options.targetLow
      , isMmol: isMmol
      , hasData: series.p50.some(point => point.v !== null)
      , yMax: isMmol ? 22 : 400
    };
    viewInstance.setData(viewModel);
  }
};
