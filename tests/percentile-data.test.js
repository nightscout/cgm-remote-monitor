'use strict';

const assert = require('node:assert/strict');
const moment = require('moment-timezone');
const percentile = require('../lib/report_plugins/percentile/percentile');

const applyTimezone = value => value.tz('UTC');
const ctx = {applyTimezone: applyTimezone, moment: moment};
const record = (minutes, value) => ({displayTime: new Date(Date.UTC(2026, 9, 1, 0, minutes)), sgv: value});

describe('Percentile series model', function () {
  it('builds one bin for every 30-minute slot of the day', function () {
    const series = percentile.buildSeries([], ctx);
    for (const key of ['p10', 'p25', 'p50', 'p75', 'p90']) {
      assert.equal(series[key].length, 48);
    }
    assert.equal(series.p50[0].t, 15);
    assert.equal(series.p50[47].t, 1425);
  });

  it('keeps empty bins as null gaps instead of fabricating values', function () {
    const series = percentile.buildSeries([], ctx);
    assert.ok(series.p50.every(point => point.v === null));
  });

  it('assigns readings to their 30-minute bin and quantiles to the right key', function () {
    const data = [
      record(5, 100)
      , record(10, 200)
      , record(20, 300)   // all inside 00:00-00:30
      , record(40, 999)   // next bin
    ];
    const series = percentile.buildSeries(data, ctx);
    const first = series.p50[0];
    const second = series.p50[1];
    assert.equal(first.t, 15);
    assert.equal(series.p10[0].v, 100);
    assert.equal(series.p25[0].v, 100);
    assert.equal(first.v, 200);
    assert.equal(series.p75[0].v, 300);
    assert.equal(series.p90[0].v, 300);
    assert.equal(second.v, 999);
  });

  it('computes uniform percentiles for a constant reading', function () {
    const data = Array.from({length: 4}, (_, i) => record(i * 5, 120));
    const series = percentile.buildSeries(data, ctx);
    assert.equal(series.p50[0].v, 120);
    assert.equal(series.p10[0].v, 120);
    assert.equal(series.p90[0].v, 120);
  });
});
