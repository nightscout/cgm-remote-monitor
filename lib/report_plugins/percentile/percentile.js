'use strict';

// Pure percentile series computation (REPORTS-concept_DE.md, Abschnitt 2).
// Builds the 10/25/50/75/90 percentile series over 30-minute bins of the day.
// The model has no document/window/$ access; timezone conversion is injected
// through ctx (applyTimezone/moment) so it stays testable without a DOM.

const statistics = require('../../report/statistics');

const MINUTE_WINDOW = 30;

function buildSeries (data, ctx) {
  const {applyTimezone, moment} = ctx;
  const series = { p10: [], p25: [], p50: [], p75: [], p90: [] };

  for (let hour = 0; hour < 24; hour++) {
    for (let minute = 0; minute < 60; minute += MINUTE_WINDOW) {
      const readings = data
          .filter(function (record) {
            const recdate = applyTimezone(moment(record.displayTime));
            return recdate.hour() === hour && recdate.minute() >= minute && recdate.minute() < minute + MINUTE_WINDOW;
          }).map(function (record) {
            return record.sgv;
          });

      const quantiles = statistics.quantile(readings, [0.1, 0.25, 0.5, 0.75, 0.9]);
      const center = hour * 60 + minute + MINUTE_WINDOW / 2;
      series.p10.push({ t: center, v: quantiles ? quantiles[0] : null });
      series.p25.push({ t: center, v: quantiles ? quantiles[1] : null });
      series.p50.push({ t: center, v: quantiles ? quantiles[2] : null });
      series.p75.push({ t: center, v: quantiles ? quantiles[3] : null });
      series.p90.push({ t: center, v: quantiles ? quantiles[4] : null });
    }
  }

  return series;
}

module.exports = { buildSeries };
