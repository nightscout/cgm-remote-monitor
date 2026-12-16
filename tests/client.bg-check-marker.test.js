'use strict';

require('should');
var createSecureDOM = require('./fixtures/secure-jsdom').createSecureDOM;
var domGlobals = require('./fixtures/dom-globals');
var display = require('../lib/display-settings');

// The BG Check treatment dot (eventType 'BG Check', drawn by
// addTreatmentCircles) follows THEME and PALETTE like a sensor reading of the
// same value: its range colour under immersive, the palette's grey under
// reserved and 2014. Its outline (grey, 2 px) does not change. A treatment
// without a glucose value keeps its plain grey fill. The glucose is read in mg/dl
// from the value that places the dot (mgdl or mmol, which
// lib/data/treatmenttocurve.js stores from glucose and units), else from glucose
// in its own units, or the display units when it has none.
describe('BG Check treatment marker colour', function () {
  var env;
  var state;
  var priorD3;
  var d3;

  // Written out rather than read from lib/display-settings.js.
  var COLOURS = {
    standard: { inrange: '#4cff00', warning: 'yellow', urgent: 'red', grey: 'grey' }
    , 'blue-orange': { inrange: '#56B4E9', warning: '#E69F00', urgent: '#D55E00', grey: 'grey' }
    , 'high-contrast': { inrange: '#77DD99', warning: '#FFFF55', urgent: '#FF7766', grey: '#B0B0B0' }
    , 'teal-violet': { inrange: '#40E0D0', warning: '#8F7BFF', urgent: '#FF2A1A', grey: 'grey' }
  };
  // urgent < 55, warning < 80, in range to 170, warning to 200, urgent above.
  var THRESHOLDS = { bgHigh: 200, bgTargetTop: 170, bgTargetBottom: 80, bgLow: 55 };
  // Each value in mg/dl and in mmol/L. 4.4 mmol/L is 79 mg/dl (warning); read
  // as mg/dl it would be urgent.
  var VALUES = {
    urgent: [{ mgdl: 40, mmol: 2.2 }, { mgdl: 250, mmol: 13.9 }]
    , warning: [{ mgdl: 70, mmol: 3.9 }, { mgdl: 79, mmol: 4.4 }, { mgdl: 180, mmol: 10 }]
    , inrange: [{ mgdl: 120, mmol: 6.7 }]
  };

  beforeEach(function () {
    priorD3 = global.d3;
    d3 = global.d3 = require('./fixtures/d3');
    delete global.window;
    delete global.document;
    env = createSecureDOM('<!DOCTYPE html><html><body></body></html>');
    state = domGlobals.installDomGlobals(env);
  });

  afterEach(function () {
    delete require.cache[require.resolve('../lib/client/renderer')];
    if (priorD3 === undefined) delete global.d3;
    else global.d3 = priorD3;
    domGlobals.restoreDomGlobals(state);
  });

  function drawDot (settings, fields) {
    d3.select(env.document.body).append('div').append('div').attr('id', 'tooltip');
    var svg = d3.select(env.document.body).append('svg');
    var client = {
      careportal: { resolveEventName: function (value) { return value; } }
      , chart: {
        basals: svg.append('g')
        , drag: svg.append('g')
        , focus: svg.append('g')
        , prevChartWidth: 900
        , xScale: function () { return 0; }
        , yScale: function () { return 0; }
      }
      , ddata: {
        profile: { getUnits: function () { return settings.units; } }
        , treatments: [Object.assign({ _id: 'bg1', eventType: 'BG Check', glucoseType: 'Finger', mills: Date.now() }, fields)]
        , tempTargetTreatments: []
      }
      , editMode: false
      , focusRangeMS: 1
      , formatTime: function () { return '12:00'; }
      , sbx: { scaleEntry: function () { return 100; } }
      , settings: Object.assign({ thresholds: THRESHOLDS }, settings)
      , translate: function (value) { return value; }
      , utils: {
        scaleMgdl: function (value) { return value; }
        , toRoundedStr: function (value) { return String(value); }
      }
    };
    require('../lib/client/renderer')(client, d3).addTreatmentCircles(new Date());
    var dot = svg.select('.treatment-dot');
    return { fill: dot.attr('fill'), stroke: dot.attr('stroke'), strokeWidth: dot.attr('stroke-width') };
  }

  // A BG Check as the server sends it: glucose and units as entered, and the
  // mg/dl or mmol/L value treatmenttocurve stored from them.
  var RECORDS = {
    'mg/dl': function (v) { return { glucose: v.mgdl, units: 'mg/dl', mgdl: v.mgdl }; }
    , 'mmol/L': function (v) { return { glucose: v.mmol, units: 'mmol', mmol: v.mmol }; }
  };

  function each (fn) {
    Object.keys(VALUES).forEach(function (range) {
      VALUES[range].forEach(function (v) { fn(range, v); });
    });
  }

  Object.keys(COLOURS).forEach(function (palette) {
    Object.keys(RECORDS).forEach(function (recordUnits) {
      ['mg/dl', 'mmol'].forEach(function (displayUnits) {
        it(palette + ', ' + recordUnits + ' record, ' + displayUnits + ' display: immersive colours by range', function () {
          each(function (range, v) {
            var dot = drawDot({ theme: 'immersive', palette: palette, units: displayUnits }, RECORDS[recordUnits](v));
            dot.fill.should.equal(COLOURS[palette][range], JSON.stringify(v));
            dot.stroke.should.equal('grey');
            dot.strokeWidth.should.equal('2');
          });
        });

        ['reserved', '2014'].forEach(function (theme) {
          it(palette + ', ' + recordUnits + ' record, ' + displayUnits + ' display: ' + theme + ' is the palette grey', function () {
            each(function (range, v) {
              var dot = drawDot({ theme: theme, palette: palette, units: displayUnits }, RECORDS[recordUnits](v));
              dot.fill.should.equal(COLOURS[palette].grey, JSON.stringify(v));
              dot.stroke.should.equal('grey');
            });
          });
        });
      });
    });
  });

  describe('records not fitted by the server (glucose and units only)', function () {
    it('glucose in mmol/L is converted before its range is taken', function () {
      drawDot({ theme: 'immersive', palette: 'blue-orange', units: 'mg/dl' }, { glucose: '4.4', units: 'mmol/L' })
        .fill.should.equal(COLOURS['blue-orange'].warning);
      drawDot({ theme: 'immersive', palette: 'blue-orange', units: 'mg/dl' }, { glucose: '13.9', units: 'mmol' })
        .fill.should.equal(COLOURS['blue-orange'].urgent);
    });

    it('glucose in mg/dl on an mmol/L display is not converted', function () {
      drawDot({ theme: 'immersive', palette: 'standard', units: 'mmol' }, { glucose: '120', units: 'mg/dL' })
        .fill.should.equal(COLOURS.standard.inrange);
    });

    it('glucose without units is in the display units', function () {
      drawDot({ theme: 'immersive', palette: 'standard', units: 'mmol' }, { glucose: '6.7' })
        .fill.should.equal(COLOURS.standard.inrange);
      drawDot({ theme: 'immersive', palette: 'standard', units: 'mg/dl' }, { glucose: '250' })
        .fill.should.equal(COLOURS.standard.urgent);
    });
  });

  it('matches the colour of a sensor reading of the same value', function () {
    Object.keys(COLOURS).forEach(function (palette) {
      ['immersive', 'reserved', '2014'].forEach(function (theme) {
        each(function (range, v) {
          var settings = { theme: theme, palette: palette, thresholds: THRESHOLDS };
          var reading = display.sgvToColor(v.mgdl, THRESHOLDS, settings);
          drawDot({ theme: theme, palette: palette, units: 'mmol' }, RECORDS['mmol/L'](v)).fill.should.equal(reading);
          drawDot({ theme: theme, palette: palette, units: 'mg/dl' }, RECORDS['mg/dl'](v)).fill.should.equal(reading);
        });
      });
    });
  });

  it('a treatment without a glucose value keeps the plain grey fill and white outline', function () {
    ['immersive', 'reserved', '2014'].forEach(function (theme) {
      var dot = drawDot({ theme: theme, palette: 'high-contrast', units: 'mg/dl' }, { eventType: 'Note', notes: 'synthetic', mgdl: 250 });
      dot.fill.should.equal('grey');
      dot.stroke.should.equal('white');
    });
  });

  it('an announcement keeps its orange fill and outline', function () {
    var dot = drawDot({ theme: 'immersive', palette: 'standard', units: 'mg/dl' }, { eventType: 'Announcement', isAnnouncement: true, notes: 'synthetic' });
    dot.fill.should.equal('orange');
    dot.stroke.should.equal('orange');
  });
});
