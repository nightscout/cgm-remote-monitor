'use strict';

require('should');

var fit = require('../lib/data/treatmenttocurve');
var reference = require('./fixtures/treatmenttocurve-reference');

// A seeded generator so a failure reproduces
function rng (seed) {
  var s = seed >>> 0;
  return function () {
    s = (s + 0x6D2B79F5) >>> 0;
    var t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function run (impl, input, rawbg) {
  var settings = require('../lib/settings')();
  settings.enable = rawbg ? ['rawbg'] : [];
  settings.units = input.units;
  var ddata = require('../lib/data/ddata')();
  ddata.sgvs = JSON.parse(JSON.stringify(input.sgvs, nanSafe)).map(restore(input.sgvs));
  ddata.cals = [{ slope: 1000, intercept: 0, scale: 1 }];
  ddata.treatments = input.treatments.map(function (t) { return Object.assign({}, t); });
  impl(ddata, { settings: settings }, { language: require('../lib/language')() });
  return ddata.treatments.map(function (t) { return [t.mgdl, t.mmol]; });
}
function nanSafe (k, v) { return v; }
function restore (orig) { return function (_, i) { return Object.assign({}, orig[i]); }; }

function generate (r, mode) {
  var base = 1700000000000;
  var n = Math.floor(r() * 12);
  var sgvs = [];
  var mills = base;
  for (var i = 0; i < n; i++) {
    mills += mode === 'dup' && r() < 0.5 ? 0 : Math.floor(r() * 4) * 60000; // ties
    var e = { mills: mills, mgdl: r() < 0.15 ? 30 + Math.floor(r() * 10) : 40 + Math.floor(r() * 300) };
    if (r() < 0.5) e.unfiltered = 100000 + Math.floor(r() * 50000), e.filtered = 100000, e.noise = 1;
    sgvs.push(e);
  }
  if (mode === 'unsorted') sgvs.sort(function () { return r() - 0.5; });
  if (mode === 'nan') sgvs.forEach(function (e) {
    var x = r();
    if (x < 0.2) e.mills = NaN; else if (x < 0.3) delete e.mills;
  });
  var treatments = [];
  for (var j = 0; j < 8; j++) {
    var t = { _id: 'id' + j, mills: base - 120000 + Math.floor(r() * (n * 4 + 4)) * 30000, insulin: '1' };
    if (r() < 0.1) t.mills = NaN;
    if (r() < 0.2) { t.glucose = 100 + Math.floor(r() * 50); t.units = r() < 0.5 ? 'mmol' : 'mgdl'; }
    if (r() < 0.3 && sgvs.length) t.mills = sgvs[Math.floor(r() * sgvs.length)].mills; // exactly on a tie
    treatments.push(t);
  }
  return { sgvs: sgvs, treatments: treatments, units: r() < 0.5 ? 'mmol' : 'mg/dl' };
}

describe('Data treatmenttocurve, new fit equals the linear-scan reference', function () {
  ['sorted', 'dup', 'unsorted', 'nan'].forEach(function (mode) {
    [false, true].forEach(function (rawbg) {
      it('is identical on randomized ' + mode + ' inputs, rawbg ' + (rawbg ? 'on' : 'off'), function () {
        var r = rng(mode.length * 7919 + (rawbg ? 1 : 0));
        for (var k = 0; k < 400; k++) {
          var input = generate(r, mode);
          var expected = run(reference, input, rawbg);
          var actual = run(fit, input, rawbg);
          actual.should.eql(expected, 'iteration ' + k + ' ' + JSON.stringify(input));
        }
      });
    });
  });

  it('is identical with an empty sgv window', function () {
    var input = { sgvs: [], treatments: [{ _id: 'a', mills: 5, insulin: '1' }], units: 'mg/dl' };
    run(fit, input, false).should.eql(run(reference, input, false));
  });
});
