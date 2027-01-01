'use strict';

/*
 * The finger-stick BG check marker follows THEME and PALETTE: under immersive
 * it takes its value's range colour from the palette, like a sensor reading;
 * under reserved and 2014 it is the palette's grey. Its shape (a larger dot
 * with a white outline) is the renderer's and does not change.
 *
 * Runs against the production bundle, like the other headless client tests:
 * rebuild it (`npm run bundle`) after changing lib/client.
 */

require('should');
var benv = require('./fixtures/benv-loader');

describe('finger-stick BG check marker colour', function ( ) {
  this.timeout(60000);

  var headless = require('./fixtures/headless')(benv, this);
  var client;

  // Written out rather than read from lib/display-settings.js.
  var COLOURS = {
    standard: { inrange: '#4cff00', warning: 'yellow', urgent: 'red', grey: 'grey' }
    , 'blue-orange': { inrange: '#56B4E9', warning: '#E69F00', urgent: '#D55E00', grey: 'grey' }
    , 'high-contrast': { inrange: '#77DD99', warning: '#FFFF55', urgent: '#FF7766', grey: '#B0B0B0' }
    , 'teal-violet': { inrange: '#40E0D0', warning: '#8F7BFF', urgent: '#FF2A1A', grey: 'grey' }
  };
  // Default test thresholds: urgent < 55, warning < 80, in range to 170,
  // warning to 200, urgent above.
  var VALUES = { urgent: [40, 250], warning: [70, 180], inrange: [120] };

  before(function (done) {
    delete require.cache[require.resolve('../node_modules/.cache/_ns_cache/public/js/bundle.app.js')];
    headless.setup({ mockAjax: true }, done);
  });

  after(function ( ) {
    headless.teardown();
  });

  beforeEach(function ( ) {
    window.io = global.io = { connect: function ( ) { return { connected: false, on: function ( ) { }, emit: function ( ) { } }; } };
    client = window.Nightscout.client;
    var hashauth = require('../lib/client/hashauth');
    hashauth.init(client, $);
    hashauth.verifyAuthentication = function mockVerifyAuthentication (next) {
      hashauth.authenticated = true;
      next(true);
    };
    client.init();
  });

  function mbgColours (theme, palette) {
    client.settings.theme = theme;
    client.settings.palette = palette;
    var now = Date.now();
    var mbgs = [];
    Object.keys(VALUES).forEach(function (range) {
      VALUES[range].forEach(function (mgdl) {
        mbgs.push({ mgdl: mgdl, mills: now - (mbgs.length + 1) * 60000, device: 'meter', range: range });
      });
    });
    client.dataUpdate({
      sgvs: [{ mgdl: 120, mills: now, direction: 'Flat', type: 'sgv' }]
      , mbgs: mbgs.map(function (m) { return { mgdl: m.mgdl, mills: m.mills, device: m.device }; })
      , treatments: []
      , devicestatus: []
    }, true);
    return mbgs.map(function (m) {
      var entry = client.entries.find(function (e) { return e.type === 'mbg' && e.mills === m.mills; });
      return { range: m.range, mgdl: m.mgdl, color: entry && entry.color };
    });
  }

  Object.keys(COLOURS).forEach(function (palette) {
    it('colours BG checks by range under immersive with the ' + palette + ' palette', function ( ) {
      mbgColours('immersive', palette).forEach(function (m) {
        m.should.have.property('color', COLOURS[palette][m.range], m.mgdl + ' mg/dl');
      });
    });

    ['reserved', '2014'].forEach(function (theme) {
      it('draws BG checks in the ' + palette + ' grey under ' + theme, function ( ) {
        mbgColours(theme, palette).forEach(function (m) {
          m.should.have.property('color', COLOURS[palette].grey, m.mgdl + ' mg/dl');
        });
      });
    });
  });

  it('matches the sensor reading colour for the same value', function ( ) {
    client.settings.theme = 'immersive';
    client.settings.palette = 'blue-orange';
    var now = Date.now();
    client.dataUpdate({
      sgvs: [{ mgdl: 250, mills: now, direction: 'Flat', type: 'sgv' }]
      , mbgs: [{ mgdl: 250, mills: now - 60000, device: 'meter' }]
      , treatments: []
      , devicestatus: []
    }, true);
    var sgv = client.entries.find(function (e) { return e.type === 'sgv' && e.mills === now; });
    var mbg = client.entries.find(function (e) { return e.type === 'mbg' && e.mills === now - 60000; });
    mbg.color.should.equal(sgv.color);
  });
});
