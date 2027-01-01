'use strict';

var http = require('http');
var ioClient = require('socket.io-client');
var should = require('should');
var language = require('../lib/language')();

var APNS_KEY = 'synthetic-apns-key-not-real';
var APNS_KEY_ID = 'SYNTHKEYID1';
var TEAM_ID = 'SYNTHTEAM1';

/* The websocket status is sent to every read-authorized socket, anonymous ones
 * included on the default `readable` role. It must carry the same filtered
 * settings REST /api/v1/status sends: a Loop APNs signing key is a secret.
 */
describe('WebSocket status carries filtered settings', function () {
  this.timeout(15000);

  var server;
  var port;
  var ctx;
  var sockets = [];

  before(function (done) {
    process.env.API_SECRET = 'this is my long pass phrase';
    process.env.LOOP_APNS_KEY = APNS_KEY;
    process.env.LOOP_APNS_KEY_ID = APNS_KEY_ID;
    process.env.LOOP_DEVELOPER_TEAM_ID = TEAM_ID;
    process.env.ENABLE = 'loop careportal';
    process.env.AUTH_DEFAULT_ROLES = 'readable';
    var env = require('../lib/server/env')();
    require('../lib/server/bootevent')(env, language).boot(function booted (booted) {
      ctx = booted;
      server = http.createServer();
      require('../lib/server/websocket')(env, ctx, server);
      server.listen(0, function () {
        port = server.address().port;
        // Prime the retained data window the authorize reply is built from;
        // the rebroadcast path needs a prior window with sgvs and cals.
        ctx.ddata.sgvs = ctx.ddata.sgvs || [];
        ctx.ddata.cals = ctx.ddata.cals || [];
        ctx.bus.emit('data-processed');
        done();
      });
    });
  });

  afterEach(function () {
    sockets.forEach(function (s) { s.disconnect(); });
    sockets = [];
  });

  after(function (done) {
    delete process.env.LOOP_APNS_KEY;
    delete process.env.LOOP_APNS_KEY_ID;
    delete process.env.LOOP_DEVELOPER_TEAM_ID;
    delete process.env.ENABLE;
    delete process.env.AUTH_DEFAULT_ROLES;
    server.close(function () { done(); });
  });

  function connect () {
    var s = ioClient('http://localhost:' + port, { reconnection: false, transports: ['websocket'] });
    sockets.push(s);
    return s;
  }

  function assertNoSecrets (status) {
    should.exist(status, 'dataUpdate carried a status');
    var wire = JSON.stringify(status);
    wire.should.not.containEql(APNS_KEY);
    wire.should.not.containEql(APNS_KEY_ID);
    wire.should.not.containEql(TEAM_ID);
    status.extendedSettings.should.have.property('loop');
    status.extendedSettings.loop.should.not.have.property('apnsKey');
    status.extendedSettings.loop.should.not.have.property('apnsKeyId');
    status.extendedSettings.loop.should.not.have.property('developerTeamId');
  }

  it('authorize {status:true} from an anonymous socket sends no secret', function (done) {
    var s = connect();
    s.on('dataUpdate', function (data) {
      assertNoSecrets(data.status);
      // Non-secret fields a client may read are still sent.
      data.status.settings.should.have.property('units');
      data.status.settings.enable.should.containEql('loop');
      done();
    });
    s.on('connect', function () { s.emit('authorize', { client: 'web', status: true }); });
  });

  it('a profile-switch rebroadcast to DataReceivers sends no secret', function (done) {
    var s = connect();
    s.on('connect', function () {
      s.emit('authorize', { client: 'web' }, function () {
        s.on('dataUpdate', function (data) {
          if (!data.status) return;
          assertNoSecrets(data.status);
          done();
        });
        // A new reading makes the delta non-empty; the changed profile switch adds the status.
        ctx.ddata.sgvs = [{ _id: 'synthetic-sgv-1', mills: Date.now(), mgdl: 100, type: 'sgv', device: 'synthetic' }];
        ctx.ddata.lastProfileFromSwitch = 'synthetic-profile-' + Date.now();
        ctx.bus.emit('data-processed');
      });
    });
  });
});
