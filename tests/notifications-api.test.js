'use strict';

const withPorts = require('./fixtures/storage-ports');

var request = require('supertest');
var should = require('should');
var Stream = require('stream');

var levels = require('../lib/levels');
var notificationsAPI = require('../lib/api/notifications-api');
var language = require('../lib/language')(); // Import the language module

function examplePlugin () {}

describe('Notifications API', function ( ) {

  it('acknowledges the active alarm once using the default duration', async function () {

    var known = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';
    delete process.env.API_SECRET;
    process.env.API_SECRET = 'this is my long pass phrase';
    var env = require('../lib/server/env')( );
    env.enclave.isApiKey(known).should.equal(true);
    env.testMode = true;

    var ctx = withPorts({
      bus: new Stream
      , ddata: {
        lastUpdated: Date.now()
      }
      , store: {
        collection: function ( ) {
          return { };
        }
      }
      , levels: levels
      , language: language
    });

    ctx.authorization = require('../lib/authorization')(env, ctx);

    var notifications = require('../lib/notifications')(env, ctx);
    ctx.notifications = notifications;

    //start fresh to we don't pick up other notifications
    ctx.bus = new Stream;
    let clears = 0;
    ctx.bus.on('notification', function callback (notify) {
      if (notify.clear) {
        clears++;
      }
    });

    var exampleWarn = {
      title: 'test'
      , message: 'testing'
      , level: levels.WARN
      , plugin: examplePlugin
    };

    notifications.resetStateForTests();
    notifications.initRequests();
    notifications.requestNotify(exampleWarn);
    notifications.findHighestAlarm().should.equal(exampleWarn);
    notifications.process();

    var app = require('express')();
    require('../lib/middleware/configure-request')(app);
    app.enable('api');
    var wares = require('../lib/middleware/')(env);
    app.use('/', notificationsAPI(app, wares, ctx));

    const ack = (query = {}) => request(app).get('/notifications/ack').query({ level: 1, ...query }).set('api-secret', known);
    await ack({ time: '' }).expect(400);
    await ack({ time: [1000, 2000] }).expect(400);
    await ack({ time: 120 * 60000 + 1 }).expect(400);
    await ack({ group: 'Pump' }).expect(400);
    clears.should.equal(0);
    await ack().expect(200);
    await ack().expect(400);
    clears.should.equal(1);
    notifications.getAlarmForTests(1).silenceTime.should.equal(30 * 60000);
  });

  it('reports a local-only acknowledgement when the shared write fails', async function localOnly () {
    const ctx = {
      bus: new Stream(), levels, ddata: {lastUpdated: Date.now()},
      authorization: {isPermitted: () => (req, res, next) => next()},
      alarmStorage: {getSnoozes: async () => [], setSnooze: async () => { throw new Error('offline'); }}
    };
    const service = ctx.notifications = require('../lib/notifications')({settings: require('../lib/settings')()}, ctx);
    const app = require('express')();
    app.enable('api');
    app.use('/', notificationsAPI(app, {}, ctx));
    service.requestNotify({title: 'test', message: 'test', plugin: examplePlugin, level: 2, eventName: 'low'});
    await service.process();
    await request(app).get('/notifications/ack?level=2&eventName=low').expect(503);
    await request(app).get('/notifications/ack?level=2&eventName=low').expect(400);
  });

  it('applies the urgent event limit over HTTP independently of display flags', async function urgentLimits () {
    const settings = require('../lib/settings')();
    settings.alarmUrgentLow = false;
    settings.alarmUrgentHigh = false;
    settings.alarmUrgentHighMins = [10, 20];
    const ctx = {
      bus: new Stream()
      , ddata: { lastUpdated: Date.now() }
      , levels
      , authorization: { isPermitted: () => (req, res, next) => next() }
    };
    const service = ctx.notifications = require('../lib/notifications')({ settings }, ctx);
    const app = require('express')();
    app.enable('api');
    app.use('/', notificationsAPI(app, {}, ctx));
    for (const [eventName, minutes] of [['low', 45], ['high', 20]]) {
      service.initRequests();
      service.requestNotify({ title: 'test', message: 'test', plugin: examplePlugin, level: 2, group: eventName, eventName });
      service.process();
      const ack = time => request(app).get('/notifications/ack').query({ level: 2, group: eventName, time });
      await ack(minutes * 60000 + 1).expect(400);
      await ack(minutes * 60000).expect(200);
    }
  });

  it('rejects a delayed high acknowledgement after the active alarm switches to low', async function delayed () {
    const ctx = {
      bus: new Stream()
      , ddata: { lastUpdated: Date.now() }
      , levels
      , authorization: { isPermitted: () => (req, res, next) => next() }
    };
    const service = ctx.notifications = require('../lib/notifications')({ settings: require('../lib/settings')() }, ctx);
    const app = require('express')();
    app.enable('api');
    app.use('/', notificationsAPI(app, {}, ctx));
    for (const eventName of ['high', 'low']) {
      service.initRequests();
      service.requestNotify({ title: 'test', message: 'test', plugin: examplePlugin, level: 2, eventName });
      service.process();
    }
    const ack = eventName => request(app).get('/notifications/ack').query({ level: 2, time: 60000, eventName });
    await ack('high').expect(400);
    await ack(['low', 'high']).expect(400);
    await ack('low').expect(200);
  });

  it('answers 200 to a Pushover callback for an unknown receipt', function (done) {
    var acks = [];
    var ctx = { pushnotify: { pushoverAck: function (body) { acks.push(body); return false; } } };
    var app = require('express')();
    app.use('/', notificationsAPI(app, {}, ctx));
    request(app)
      .post('/notifications/pushovercallback')
      .type('form')
      .send({ receipt: 'gone', acknowledged: '1' })
      .expect(200)
      .end(function (err) {
        should.not.exist(err);
        acks.should.have.length(1);
        acks[0].receipt.should.equal('gone');
        done();
      });
  });

  it('acknowledges a known receipt once and answers 200 to its repeated callback', async function () {
    var acks = [];
    var ctx = withPorts({
      bus: new Stream
      , levels: levels
      , notifications: { currentAlarmId () { return 1; }, ackFromClient (...args) { acks.push(args); return true; } }
      , pushover: {
        send: function (notify, callback) {
          callback(null, JSON.stringify({ receipt: 'known' }));
        }
      }
    });
    var env = {
      settings: {
        isAlarmEventEnabled: function () { return true; }
        , snoozeFirstMinsForAlarmEvent: function () { return 15; }
      }
    };
    ctx.pushnotify = require('../lib/server/pushnotify')(env, ctx);
    var app = require('express')();
    app.use('/', notificationsAPI(app, {}, ctx));

    try {
      ctx.pushnotify.emitNotification({ level: levels.WARN, group: 'default', plugin: { name: 'test' } });
      await request(app).post('/notifications/pushovercallback').type('form')
        .send({ receipt: 'known', acknowledged: '1' }).expect(200);
      await request(app).post('/notifications/pushovercallback').type('form')
        .send({ receipt: 'known', acknowledged: '1' }).expect(200);
      should.deepEqual(acks, [[levels.WARN, 'default', 15 * 60 * 1000, undefined]]);
    } finally {
      ctx.bus.emit('teardown');
    }
  });

});