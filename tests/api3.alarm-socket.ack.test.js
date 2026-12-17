/* eslint require-atomic-updates: 0 */
'use strict';

require('should');
const { onlyIn } = require('./fixtures/api3/role');

// Admission to the alarm channel allows viewing. Each acknowledgement
// separately requires notifications:*:ack on the current credential.
onlyIn('single', 'subject is the alarm socket (websocket)').describe('Alarm socket ack authorization', function () {
  const self = this
    , instance = require('./fixtures/api3/instance')
    , authSubject = require('./fixtures/api3/authSubject')
    , io = require('socket.io-client')
    ;

  this.timeout(30000);

  function connect (inst) {
    return new Promise(function (resolve, reject) {
      const socket = io(`${inst.baseUrl}/alarm`, {
        transports: ['websocket']
        , forceNew: true
        , reconnection: false
        , rejectUnauthorized: false
      });
      socket.on('connect', function onConnect () { resolve(socket); });
      socket.on('connect_error', reject);
    });
  }

  function subscribe (socket, message) {
    return new Promise(function (resolve) {
      socket.emit('subscribe', message, resolve);
    });
  }

  before(async () => {
    self.instance = await instance.create({ useHttps: false, authDefaultRoles: 'denied' });

    const authResult = await authSubject(self.instance.ctx.authorization.storage, [], self.instance.app);
    self.accessToken = authResult.accessToken;

    // Record what reaches the global ack, rather than inspecting alarm state,
    // so the assertion is about authorization and not about snooze arithmetic.
    const original = self.instance.ctx.notifications.ackFromClient;
    self.acked = [];
    self.instance.ctx.notifications.ackFromClient = function recordAck (level, group, silenceTime) {
      self.acked.push({ level, group, silenceTime });
      return true;
    };

    self.readOnly = await connect(self.instance);
    self.admin = await connect(self.instance);

    await subscribe(self.readOnly, { accessToken: self.accessToken.read });
    self.refusals = [];
    self.readOnly.on('ack_error', function recordError (event) { self.refusals.push(event); });
    self.readOnly.emit('ack', 2, 'default', 60000);
    // This callback also confirms delivery of any preceding sender-only event.
    self.readOnlyReply = await self.readOnly.timeout(3000).emitWithAck('ack', 2, 'default', 60000);
    self.afterReadOnly = self.acked.length;

    await subscribe(self.admin, { accessToken: self.accessToken.adminAll });
    self.adminReply = await self.admin.timeout(3000).emitWithAck('ack', 2, 'default', 60000);
    self.afterAdmin = self.acked.length;
    self.instance.ctx.notifications.ackFromClient = original;
  });

  after(async () => {
    [self.readOnly, self.admin].forEach(function eachSocket (socket) {
      if (socket && socket.connected) { socket.disconnect(); }
    });
    self.instance.ctx.bus.teardown();
  });


  it('declines read-only snoozes with sender-only feedback', function readOnly () {
    self.readOnlyReply.should.eql({ success: false });
    self.afterReadOnly.should.equal(0);
    self.refusals.should.eql([{ success: false }]);
  });


  it('should honour ack from a token that may ack', () => {
    self.adminReply.should.eql({ success: true });
    self.afterAdmin.should.equal(1);
    self.acked[0].level.should.equal(2);
    self.acked[0].group.should.equal('default');
  });

  it('waits for shared persistence and reports an unconfirmed write to the sender', async function unconfirmed () {
    const { notifications } = self.instance.ctx;
    const original = notifications.ackFromClient;
    try {
      notifications.ackFromClient = async () => null;
      const reply = await self.admin.timeout(3000).emitWithAck('ack', 2, 'default', 60000);
      reply.should.eql({success: false});
    } finally {
      notifications.ackFromClient = original;
    }
  });

  it('enforces the active alarm limit and returns feedback to the sender', async function activeLimit () {
    const { ctx, env } = self.instance;
    ctx.ddata.lastUpdated = Date.now();
    ctx.notifications.initRequests();
    ctx.notifications.requestNotify({
      level: 2, eventName: 'low', title: 'test', message: 'test', plugin: { name: 'test' }
    });
    ctx.notifications.process();
    const rejected = new Promise(resolve => self.admin.once('ack_error', resolve));
    self.admin.emit('ack', 2, 'default', 46 * 60000);
    (await rejected).success.should.equal(false);
    const ack = (...args) => self.admin.timeout(3000).emitWithAck('ack', 2, 'default', ...args);
    (await ack(null)).success.should.equal(false);
    (await ack()).success.should.equal(true);
    const previous = env.testMode;
    try {
      env.testMode = true;
      ctx.notifications.getAlarmForTests(2, 'default', 'low').silenceTime.should.equal(30 * 60000);
    } finally {
      env.testMode = previous;
    }
    (await ack(60000)).success.should.equal(false);
    self.refusals.should.eql([{ success: false }], 'other viewers receive no errors from the sender');
  });

  it('matches the direction on a delayed socket acknowledgement', async function direction () {
    const { ctx } = self.instance;
    const group = 'glucose';
    for (const eventName of ['low', 'high']) {
      ctx.ddata.lastUpdated = Date.now();
      ctx.notifications.initRequests();
      ctx.notifications.requestNotify({ level: 2, group, eventName, title: 'test', message: 'test', plugin: { name: 'test' } });
      ctx.notifications.process();
    }
    const ack = eventName => self.admin.timeout(3000).emitWithAck('ack', 2, group, 60000, eventName);
    (await ack('low')).success.should.equal(false);
    (await ack('high')).success.should.equal(true);
  });

  it('uses the emitted type for urgent alarms even with mixed enable flags', async function mixedFlags () {
    const { ctx, env } = self.instance;
    const original = env.settings;
    try {
      env.settings = require('../lib/settings')();
      Object.assign(env.settings, {
        alarmUrgentLow: false
        , alarmUrgentHigh: false
        , alarmUrgentHighMins: [10, 20]
      });
      for (const [eventName, minutes] of [['low', 45], ['high', 20]]) {
        ctx.ddata.lastUpdated = Date.now();
        ctx.notifications.initRequests();
        ctx.notifications.requestNotify({
          level: 2, eventName, group: eventName, title: 'test', message: 'test', plugin: { name: 'test' }
        });
        ctx.notifications.process();
        const ack = time => self.admin.timeout(3000).emitWithAck('ack', 2, eventName, time);
        (await ack(minutes * 60000 + 1)).success.should.equal(false);
        (await ack(minutes * 60000)).success.should.equal(true);
      }
    } finally {
      env.settings = original;
    }
  });
});
