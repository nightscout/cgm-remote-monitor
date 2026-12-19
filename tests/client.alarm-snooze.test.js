'use strict';

/*
 * Snoozes on a page without shared acknowledgement permission.
 *
 * On a site with the default `readable` role, a page that has not entered
 * the API secret subscribes to alarms without the notifications:*:ack
 * permission. The server declines the ack that "Silence for N minutes" sends
 * from that page and sends the alarm again on its next heartbeat, so the page
 * sounded again within a minute whatever snooze was chosen.
 *
 * The recording socket only receives replies explicitly delivered by a test. These run against the production bundle, so rebuild it
 * with `npm run bundle` after changing lib/client.
 */

require('should');
var benv = require('./fixtures/benv-loader');

describe('client alarm snooze and recovery', function ( ) {
  this.timeout(60000);

  var headless = require('./fixtures/headless')(benv, this);
  var handlers, acks;

  // Every io.connect() returns a socket that records its handlers by
  // namespace and every ack the page sends.
  function recordingIo ( ) {
    handlers = { main: { }, alarm: { } };
    acks = [];
    return {
      connect: function mockConnect (nsp) {
        var bucket = nsp === '/alarm' ? handlers.alarm : handlers.main;
        return {
          connected: true
          , on: function mockOn (event, callback) {
            bucket[event] = callback;
            if (event === 'connect' && nsp !== '/alarm') { callback(); }
          }
          , emit: function mockEmit (event, data, callback) {
            if (event === 'authorize' && callback) { callback({ read: true }); }
            if (event === 'ack') { acks.push(Array.prototype.slice.call(arguments, 1)); }
          }
        };
      }
    };
  }

  function urgentLow ( ) {
    return { level: 2, group: 'default', eventName: 'low', title: 'Urgent LOW', message: 'BG Now: 44 mg/dl', timestamp: Date.now() };
  }

  function low ( ) {
    return { level: 1, group: 'default', eventName: 'low', title: 'LOW', message: 'BG Now: 44 mg/dl', timestamp: Date.now() };
  }

  function pumpWarning ( ) {
    return { level: 1, group: 'Pump', title: 'Warning, Pump Reservoir Low', message: 'Pump Reservoir Low', timestamp: Date.now() };
  }

  var client, container, checkTimeAgo;

  before(function (done) {
    // Another headless suite may already have loaded the bundle in this
    // process, see client.alarm-no-reading.test.js.
    delete require.cache[require.resolve('../node_modules/.cache/_ns_cache/public/js/bundle.app.js')];
    headless.setup({ mockAjax: true }, done);
  });

  after(function ( ) {
    headless.teardown();
  });

  beforeEach(function ( ) {
    window.io = global.io = recordingIo();
    client = window.Nightscout.client;
    client.latestSGV = undefined;
    var hashauth = require('../lib/client/hashauth');
    hashauth.init(client, $);
    hashauth.verifyAuthentication = function mockVerifyAuthentication (next) {
      hashauth.authenticated = true;
      next(true);
    };
    container = $('#container');
    container.removeClass('alarming urgent warning');
    // Run the scheduled stale-data check on demand, without a ten-second wait.
    const schedule = global.setTimeout;
    checkTimeAgo = undefined;
    global.setTimeout = function captureClock (fn, ms, ...args) {
      if (ms === 10000 && !checkTimeAgo) {
        checkTimeAgo = fn;
        return;
      }
      return schedule(fn, ms, ...args);
    };
    try {
      client.init();
    } finally {
      global.setTimeout = schedule;
    }
    client.dataUpdate({
      sgvs: [{ mgdl: 44, mills: Date.now(), direction: 'Flat', type: 'sgv' }]
      , treatments: []
      , devicestatus: []
    }, true);
  });

  it('stops a recovered stale alarm without requesting a shared snooze', function automaticRecovery () {
    const original = client.timeago.checkStatus;
    try {
      client.timeago.checkStatus = () => 'warn';
      checkTimeAgo();
      alarming().should.equal(true);
      client.timeago.checkStatus = () => 'current';
      stopping(checkTimeAgo);
      alarming().should.equal(false);
      container.hasClass('alarming-timeago').should.equal(false);
      acks.should.eql([]);
    } finally {
      client.timeago.checkStatus = original;
    }
  });

  it('still sends a manual snooze for a server Time Ago alarm', function manualTimeAgo () {
    deliver('alarm', { level: 1, group: 'Time Ago', eventName: 'timeago', title: 'Stale', message: 'Stale' });
    silenceFor(30);
    acks.should.eql([[1, 'Time Ago', 30 * 60000]]);
  });

  it('explains a declined snooze and keeps the local timer without retrying', function localSnooze () {
    const previous = client.browserUtils.showNotification;
    const notices = [];
    try {
      client.browserUtils.showNotification = (text, type) => notices.push({ text, type });
      deliver('urgent_alarm', urgentLow());
      silenceFor(30);
      deliver('ack_error', { success: false });
      deliver('urgent_alarm', urgentLow());
      alarming().should.equal(false);
      notices.length.should.equal(1);
      notices[0].type.should.equal('warn');
      notices[0].text.should.match(/Other devices/);
      acks.should.eql([[2, 'default', 30 * 60000, 'low']]);
    } finally {
      client.browserUtils.showNotification = previous;
    }
  });

  function deliver (event, notify) {
    handlers.alarm.should.have.property(event);
    handlers.alarm[event](notify);
  }

  // jsdom cannot draw the chart, so the chart redraw that ends stopAlarm
  // throws after the alarm is stopped and any ack is sent.
  function stopping (action) {
    try {
      action();
    } catch (e) {
      if (!/theBrush/.test(e.message)) { throw e; }
    }
  }

  function silenceFor (mins) {
    var option = $('#silenceBtn a[data-snooze-time="' + mins * 60 * 1000 + '"]');
    option.length.should.equal(1);
    stopping(function clickOption ( ) { option.trigger('click'); });
  }

  function alarming ( ) {
    return container.hasClass('alarming');
  }

  for (const [from, to] of [['high', 'low'], ['low', 'high']]) {
    for (const mode of ['enabled', 'disabled', 'snoozed']) {
      it('retires ' + from + ' when ' + to + ' is ' + mode + ' on the page', function replaceAlarm () {
        const bus = new (require('node:events').EventEmitter)();
        const ctx = { bus, levels: require('../lib/levels'), ddata: { lastUpdated: Date.now() } };
        const service = require('../lib/notifications')({ settings: client.settings }, ctx);
        const setting = to === 'low' ? 'alarmUrgentLow' : 'alarmUrgentHigh';
        const previous = client.settings[setting];
        bus.on('notification', function forward (event) {
          stopping(function receive () { deliver(event.clear ? 'clear_alarm' : 'urgent_alarm', event); });
        });
        function tick (eventName) {
          ctx.ddata.lastUpdated += 60000;
          const mgdl = eventName === 'high' ? 300 : eventName === 'low' ? 45 : 100;
          client.dataUpdate({
            sgvs: [{ mgdl, mills: ctx.ddata.lastUpdated, direction: 'Flat', type: 'sgv' }]
            , treatments: []
            , devicestatus: []
          }, true);
          service.initRequests();
          if (eventName) service.requestNotify({ ...urgentLow(), eventName, title: eventName, plugin: { name: 'test' } });
          service.process();
        }
        try {
          client.settings[setting] = mode !== 'disabled';
          if (mode === 'snoozed') {
            tick(to);
            silenceFor(30);
          }
          tick(from);
          alarming().should.equal(true);
          tick(to);
          alarming().should.equal(mode === 'enabled');
          tick();
          alarming().should.equal(false);
          acks.length.should.equal(mode === 'snoozed' ? 1 : 0);
        } finally {
          client.settings[setting] = previous;
          bus.emit('teardown');
        }
      });
    }

    it('presents ' + to + ' during a local ' + from + ' snooze', function opposite () {
      function reading (direction) {
        const mgdl = direction === 'high' ? 300 : 45;
        client.dataUpdate({
          sgvs: [{ mgdl, mills: Date.now() + mgdl, direction: 'Flat', type: 'sgv' }]
          , treatments: []
          , devicestatus: []
        }, true);
      }
      reading(from);
      deliver('urgent_alarm', { ...urgentLow(), eventName: from, title: from });
      silenceFor(30);
      reading(to);
      deliver('alarm', { ...low(), eventName: to, title: to });
      alarming().should.equal(true);
      deliver('urgent_alarm', { ...urgentLow(), eventName: to, title: to });
      deliver('clear_alarm', { clear: true, group: 'default', eventName: from });
      alarming().should.equal(true);
      acks.should.eql([[2, 'default', 1800000, from]]);
    });
  }

  it('keeps an urgent alarm quiet for the snooze chosen on the page', function ( ) {
    deliver('urgent_alarm', urgentLow());
    alarming().should.equal(true);

    silenceFor(30);
    alarming().should.equal(false);
    acks.should.eql([[2, 'default', 30 * 60 * 1000, 'low']]);

    deliver('urgent_alarm', urgentLow());
    alarming().should.equal(false);
  });

  it('keeps a warning in the same group quiet after an urgent snooze', function ( ) {
    deliver('urgent_alarm', urgentLow());
    silenceFor(30);

    deliver('alarm', low());
    alarming().should.equal(false);
  });

  it('still sounds an alarm in another group', function ( ) {
    deliver('urgent_alarm', urgentLow());
    silenceFor(30);

    deliver('alarm', pumpWarning());
    alarming().should.equal(true);
  });

  it('does not let a warning snooze cover an urgent alarm', function ( ) {
    deliver('alarm', low());
    silenceFor(15);

    deliver('urgent_alarm', urgentLow());
    alarming().should.equal(true);
  });

  it('sounds again once the snooze has run out', function ( ) {
    deliver('urgent_alarm', urgentLow());
    silenceFor(15);

    var realNow = Date.now;
    Date.now = function sixteenMinutesLater ( ) { return realNow() + 16 * 60 * 1000; };
    try {
      deliver('urgent_alarm', urgentLow());
    } finally {
      Date.now = realNow;
    }
    alarming().should.equal(true);
  });

  it('does not treat an all clear from the server as a snooze', function ( ) {
    deliver('urgent_alarm', urgentLow());
    stopping(function allClear ( ) {
      deliver('clear_alarm', { clear: true, title: 'All Clear', message: 'Auto ack\'d alarm(s)', group: 'default' });
    });
    alarming().should.equal(false);

    deliver('urgent_alarm', urgentLow());
    alarming().should.equal(true);
  });
});
