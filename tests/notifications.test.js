var should = require('should');
var Stream = require('stream');

var levels = require('../lib/levels');

describe('notifications', function ( ) {

  var env = {testMode: true};

  var ctx = {
    bus: new Stream
    , ddata: {
      lastUpdated: Date.now()
    }
    , levels: levels
  };

  var notifications = require('../lib/notifications')(env, ctx);

  function examplePlugin () {}

  var exampleInfo = {
    title: 'test'
    , message: 'testing'
    , level: levels.INFO
    , plugin: examplePlugin
  };

  var exampleWarn = {
    title: 'test'
    , message: 'testing'
    , level: levels.WARN
    , plugin: examplePlugin
  };

  var exampleUrgent = {
    title: 'test'
    , message: 'testing'
    , level: levels.URGENT
    , plugin: examplePlugin
  };

  var exampleSnooze = {
    level: levels.WARN
    , title: 'exampleSnooze'
    , message: 'exampleSnooze message'
    , lengthMills: 10000
  };

  var exampleSnoozeNone = {
    level: levels.WARN
    , title: 'exampleSnoozeNone'
    , message: 'exampleSnoozeNone message'
    , lengthMills: 1
  };

  var exampleSnoozeUrgent = {
    level: levels.URGENT
    , title: 'exampleSnoozeUrgent'
    , message: 'exampleSnoozeUrgent message'
    , lengthMills: 10000
  };


  function expectNotification (check, done) {
    //start fresh to we don't pick up other notifications
    ctx.bus = new Stream;
    //if notification doesn't get called test will time out
    ctx.bus.on('notification', function callback (notify) {
      if (check(notify)) {
        done();
      }
    });
  }

  function clearToDone (done) {
    expectNotification(function expectClear (notify) {
      return notify.clear;
    }, done);
  }

  function notifyToDone (done) {
    expectNotification(function expectNotClear (notify) {
      return ! notify.clear;
    }, done);
  }

  it('initAndReInit', function (done) {
    notifications.initRequests();
    notifications.requestNotify(exampleWarn);
    notifications.findHighestAlarm().should.equal(exampleWarn);
    notifications.initRequests();
    should.not.exist(notifications.findHighestAlarm());
    done();
  });


  it('emitAWarning', function (done) {
    //start fresh to we don't pick up other notifications
    ctx.bus = new Stream;
    //if notification doesn't get called test will time out
    ctx.bus.on('notification', function callback ( ) {
      done();
    });

    notifications.resetStateForTests();
    notifications.initRequests();
    notifications.requestNotify(exampleWarn);
    notifications.findHighestAlarm().should.equal(exampleWarn);
    notifications.process();
  });

  it('emitAnInfo', function (done) {
    notifyToDone(done);

    notifications.resetStateForTests();
    notifications.initRequests();
    notifications.requestNotify(exampleInfo);
    should.not.exist(notifications.findHighestAlarm());

    notifications.process();
  });

  it('emitAllClear 1 time after alarm is auto acked', function (done) {
    clearToDone(done);

    notifications.resetStateForTests();
    notifications.initRequests();
    notifications.requestNotify(exampleWarn);
    notifications.findHighestAlarm().should.equal(exampleWarn);
    notifications.process();

    notifications.initRequests();
    //don't request a notify this time, and an auto ack should be sent
    should.not.exist(notifications.findHighestAlarm());
    notifications.process();

    var alarm = notifications.getAlarmForTests(levels.WARN);
    alarm.level.should.equal(levels.WARN);
    alarm.silenceTime.should.equal(1);
    alarm.lastAckTime.should.be.approximately(Date.now(), 2000);
    should.not.exist(alarm.lastEmitTime);

    //clear last emit time, even with that all clear shouldn't be sent again since there was no alarm cleared
    delete alarm.lastEmitTime;

    //process 1 more time to make sure all clear is only sent once
    notifications.initRequests();
    //don't request a notify this time, and an auto ack should be sent
    should.not.exist(notifications.findHighestAlarm());
    notifications.process();
  });

  it('Can be snoozed', function (done) {
    notifyToDone(done); //shouldn't get called

    notifications.resetStateForTests();
    notifications.initRequests();
    notifications.requestNotify(exampleWarn);
    notifications.requestSnooze(exampleSnooze);
    notifications.snoozedBy(exampleWarn).should.equal(exampleSnooze);
    notifications.process();

    done();
  });

  it('Can be snoozed by last snooze', function (done) {
    notifyToDone(done); //shouldn't get called

    notifications.resetStateForTests();
    notifications.initRequests();
    notifications.requestNotify(exampleWarn);
    notifications.requestSnooze(exampleSnoozeNone);
    notifications.requestSnooze(exampleSnooze);
    notifications.snoozedBy(exampleWarn).should.equal(exampleSnooze);
    notifications.process();

    done();
  });

  it('Urgent alarms can\'t be snoozed by warn', function (done) {
    clearToDone(done); //shouldn't get called

    notifications.resetStateForTests();
    notifications.initRequests();
    notifications.requestNotify(exampleUrgent);
    notifications.requestSnooze(exampleSnooze);
    should.not.exist(notifications.snoozedBy(exampleUrgent));
    notifications.process();

    done();
  });

  it('Warnings can be snoozed by urgent', function (done) {
    notifyToDone(done); //shouldn't get called

    notifications.resetStateForTests();
    notifications.initRequests();
    notifications.requestNotify(exampleWarn);
    notifications.requestSnooze(exampleSnoozeUrgent);
    notifications.snoozedBy(exampleWarn).should.equal(exampleSnoozeUrgent);
    notifications.process();

    done();
  });

});

describe('shared alarm snoozes from clients', function () {
  const assert = require('node:assert/strict');
  let settings, ctx, service, events;

  beforeEach(function () {
    settings = require('../lib/settings')();
    ctx = { bus: new Stream(), ddata: { lastUpdated: Date.now() }, levels };
    service = require('../lib/notifications')({ settings, testMode: true }, ctx);
    events = [];
    ctx.bus.on('notification', event => events.push(event));
  });

  function raise (level, eventName, group = 'default') {
    service.initRequests();
    service.requestNotify({ level, group, eventName, title: 'test', message: 'test', plugin: { name: 'test' } });
    service.process();
  }

  for (const [level, name, limit] of [[2, 'low', 45], [1, 'low', 60], [2, 'high', 120],
    [1, 'high', 120], [2, 'other', 120], [1, 'other', 120]]) {
    it('uses the configured ' + name + ' limit at level ' + level, async function () {
      raise(level, name);
      assert.equal(await service.ackFromClient(level, 'default', limit * 60000 + 1), false);
      assert.equal(events.length, 1);
      assert.equal(await service.ackFromClient(String(level), 'default', String(limit * 60000)), true);
      assert.equal(service.getAlarmForTests(level, 'default', name).silenceTime, limit * 60000);
      assert.equal(events.length, 2);
      assert.equal(events[1].clear, true);
    });
  }

  for (const [from, to] of [['high', 'low'], ['low', 'high']]) {
    for (const level of [levels.WARN, levels.URGENT]) {
      it('keeps ' + from + ' and ' + to + ' independent at level ' + level, async function changeDirection () {
        raise(level, from);
        assert.equal(await service.ackFromClient(level, 'default', 30 * 60000, from), true);
        ctx.ddata.lastUpdated += 5 * 60000;
        service.initRequests();
        service.process(); // in range
        raise(1, from);
        assert.equal(events.length, 2);
        raise(level, to);
        assert.equal(events[2]?.eventName, to);
        assert.equal(await service.ackFromClient(level, 'default', 60000, from), false);
        assert.equal(events.length, 3);
        assert.equal(await service.ackFromClient(level, 'default', 60000, to), true);
        ctx.ddata.lastUpdated += 2 * 60000;
        raise(level, from);
        assert.equal(events.length, 4, 'the original snooze still applies');
        raise(level, to);
        assert.equal(events[4].eventName, to);
      });
    }
  }

  it('delivers a low warning during a snoozed urgent high, even with competing requests', async function competing () {
    raise(2, 'high');
    assert.equal(await service.ackFromClient(2, 'default', 120 * 60000), true);
    ctx.ddata.lastUpdated += 50 * 60000;
    service.initRequests();
    for (const [level, eventName] of [[2, 'high'], [1, 'low']]) {
      service.requestNotify({ level, eventName, title: 'test', message: 'test', plugin: { name: 'test' } });
    }
    service.process();
    assert.equal(events[2]?.eventName, 'low');
    raise(2, 'low');
    assert.equal(events[3].eventName, 'low');
    ctx.ddata.lastUpdated += 71 * 60000;
    raise(2, 'high');
    assert.equal(events[4].clear, true);
    assert.equal(events[4].eventName, 'low');
    assert.equal(events[5].eventName, 'high');
  });

  it('starts both automatic timers during a short manual snooze without extending them on repeat', async function manualOverlap () {
    const realNow = Date.now;
    const start = realNow();
    function minute (offset) {
      ctx.ddata.lastUpdated = start + offset * 60000;
      Date.now = function now () { return ctx.ddata.lastUpdated; };
    }
    try {
      minute(0);
      raise(2, 'high');
      assert.equal(await service.ackFromClient(2, 'default', 5 * 60000, 'high'), true);
      for (const offset of [1, 8]) {
        minute(offset);
        service.initRequests();
        const high = { level: 2, eventName: 'high', title: 'preview', message: 'test' };
        service.requestNotify({ ...high, plugin: { name: 'test' } });
        service.requestSnooze({ ...high, lengthMills: 30 * 60000 });
        service.requestSnooze({ level: 2, title: 'treatment', message: 'test', lengthMills: 20 * 60000 });
        service.process();
      }
      minute(22);
      const count = events.length;
      raise(2, 'high');
      assert.equal(events.length, count);
      raise(2, 'low');
      assert.equal(events.at(-1).eventName, 'low');
      minute(32);
      raise(2, 'high');
      assert.equal(events.at(-1).eventName, 'high');
      assert.ok(!events.at(-1).clear);
    } finally {
      Date.now = realNow;
    }
  });

  for (const highMinutes of [20, 30]) {
    for (const highFirst of [true, false]) {
      it('keeps both automatic snooze scopes for ' + highMinutes + ' min high, high first ' + highFirst, function overlap () {
        const high = { level: 2, eventName: 'high', title: 'preview', message: 'test', lengthMills: highMinutes * 60000 };
        const treatment = { level: 2, title: 'treatment', message: 'test', lengthMills: 20 * 60000 };
        service.requestNotify({ ...high, plugin: { name: 'test' } });
        for (const request of highFirst ? [high, treatment] : [treatment, high]) service.requestSnooze(request);
        service.process();
        assert.equal(events.length, 1);
        assert.ok(events[0].clear);
        // Treatment requests stop after ten minutes. The group timer must survive.
        ctx.ddata.lastUpdated += 12 * 60000;
        raise(2, 'low');
        assert.equal(events.length, 1);
        ctx.ddata.lastUpdated += 9 * 60000;
        raise(1, 'high');
        assert.equal(events.length, highMinutes === 20 ? 2 : 1);
        raise(2, 'low');
        assert.equal(events.at(-1).eventName, 'low');
        ctx.ddata.lastUpdated += 10 * 60000;
        raise(2, 'high');
        assert.equal(events.at(-1).eventName, 'high');
        assert.ok(!events.at(-1).clear);
      });
    }
  }

  it('keeps treatment snoozes group-wide', function treatment () {
    service.initRequests();
    service.requestNotify({ level: 2, eventName: 'high', title: 'test', message: 'test', plugin: { name: 'test' } });
    service.requestSnooze({ level: 2, title: 'treatment', message: 'test', lengthMills: 600000 });
    service.process();
    ctx.ddata.lastUpdated += 300000;
    raise(2, 'low');
    assert.equal(events.length, 1);
    assert.ok(events[0].clear);
  });

  it('uses the current direction for legacy clients and never trusts a supplied one', async function legacy () {
    raise(2, 'high');
    raise(2, 'low');
    for (const name of ['high', '', null, false, 2, ['low'], {}]) {
      assert.equal(await service.ackFromClient(2, 'default', 60000, name), false);
    }
    assert.equal(await service.ackFromClient(2, 'default', 60000), true);
    assert.equal(events[1].clear, true);
    assert.equal(events[1].eventName, 'high');
    assert.equal(events[3].clear, true);
    assert.equal(events[3].eventName, 'low');
    raise(2, 'high');
    assert.equal(events[4].eventName, 'high');
  });

  it('covers the entire urgent snooze after escalation from a shorter warning', async function escalation () {
    raise(1, 'low');
    assert.ok(await service.ackFromClient(1, 'default', 60000));
    raise(2, 'low');
    assert.ok(await service.ackFromClient(2, 'default', 600000));
    ctx.ddata.lastUpdated += 120000;
    raise(1, 'low');
    assert.equal(events.length, 4);
    raise(1, 'high');
    assert.equal(events[4].eventName, 'high');
  });

  it('rejects invalid durations without changing state or clearing the alarm', async function () {
    raise(2, 'low');
    const alarm = service.getAlarmForTests(2, 'default', 'low');
    const before = { ...alarm };
    for (const duration of [0, -1, 0.5, NaN, Infinity, '', ' 1', '1e3', '3.4', '5s', '0', null, true, [1], {}, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(await service.ackFromClient(2, 'default', duration), false);
    }
    assert.deepEqual({ ...alarm }, before);
    assert.equal(events.length, 1);
    assert.equal(await service.ackFromClient(2, 'default', 1), true);
  });

  it('bounds an omitted duration by the longest valid server option', async function () {
    settings.alarmUrgentLowMins = [10, 5, -1, NaN, Infinity];
    raise(2, 'low');
    assert.equal(await service.ackFromClient(2, 'default'), true);
    assert.equal(service.getAlarmForTests(2, 'default', 'low').silenceTime, 600000);
    assert.equal(service.getAlarmForTests(1, 'default', 'low').silenceTime, 600000);
  });

  it('respects longer custom options and fails closed without a valid choice', async function () {
    settings.alarmWarnMins = [0, -1, NaN];
    raise(1, 'pump', 'Pump');
    assert.equal(await service.ackFromClient(1, 'Pump'), false);
    settings.alarmWarnMins = [150, 60];
    assert.equal(await service.ackFromClient(1, 'Pump', 150 * 60000), true);
  });

  it('requires the current emitted event, including after escalation and auto-clear', async function () {
    assert.equal(await service.ackFromClient(1, 'default'), false);
    raise(1, 'high');
    raise(2, 'high');
    raise(2, 'low');
    assert.equal(await service.ackFromClient(1, 'default'), false);
    assert.equal(await service.ackFromClient(2, 'Pump'), false);
    assert.equal(await service.ackFromClient(2, 'default', 60 * 60000), false);
    service.initRequests();
    service.process();
    assert.equal(await service.ackFromClient(2, 'default'), false);
    assert.equal(service.getAlarmForTests(2, 'default', 'low').silenceTime, 1);
  });

  it('prevents extension, allows escalation and emits again after expiry', async function () {
    raise(1, 'low');
    assert.equal(await service.ackFromClient(1, 'default', 60000), true);
    assert.equal(await service.ackFromClient(1, 'default'), false);
    const warning = service.getAlarmForTests(1, 'default', 'low');
    assert.equal(warning.silenceTime, 60000);
    ctx.ddata.lastUpdated = warning.lastAckTime + 1;
    raise(1, 'low');
    assert.equal(events.length, 2);
    raise(2, 'low');
    assert.equal(events[2].level, 2);
    ctx.ddata.lastUpdated = warning.lastAckTime + 60001;
    raise(1, 'low');
    assert.equal(events[3].level, 1);
  });
});
