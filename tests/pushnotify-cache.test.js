'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const {createRequire} = require('module');
const NotificationCache = require('../lib/utils/notification-cache');
const levels = require('../lib/levels');

function initialize(env, ctx, caches) {
  const filename = path.resolve(__dirname, '../lib/server/pushnotify.js');
  const localRequire = createRequire(filename);
  const sandbox = {module: {exports: {}}, console: {info() {}, warn() {}, error() {}}, require(name) {
    if (name !== '../utils/notification-cache') return localRequire(name);
    return function (options) {
      const cache = new NotificationCache(options);
      caches.push(cache);
      return cache;
    };
  }};
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, {filename});
  return sandbox.module.exports(env, ctx);
}

function notification() {
  return {notifyhash: 'fixture-key', title: 'Fixture', message: 'Fixture message', plugin: {name: 'fixture'},
    level: levels.WARN, group: 'fixture-group', eventName: 'fixture-event'};
}

describe('push notification deduplication cache', function () {
  let caches, now, originalNow, env, ctx, sent, acknowledgements;
  beforeEach(function () {
    caches = []; now = 1700000000000; originalNow = Date.now;
    Date.now = () => now;
    sent = []; acknowledgements = [];
    env = {settings: {isAlarmEventEnabled: () => true, snoozeFirstMinsForAlarmEvent: notify => {
      assert.strictEqual(notify.eventName, 'fixture-event'); return 7;
    }}};
    ctx = {levels, notifications: {currentAlarmId () { return 1; }, ackFromClient (...args) { acknowledgements.push(args); return true; }}, pushover: {
      send(notify, callback) { sent.push(notify); callback(null, JSON.stringify({receipt: 'fixture-receipt'})); }
    }};
  });
  afterEach(function () { Date.now = originalNow; caches.forEach(cache => cache.close()); });

  it('retains a presence marker but preserves receipt fields and acknowledgement semantics', async function () {
    const push = initialize(env, ctx, caches);
    const payload = notification();
    payload.large = Array.from({length: 1000}, (_,i) => ({index: i, details: 'unused cache payload'}));
    push.emitNotification(payload);
    assert.strictEqual(caches[1].get(payload.key), true);
    const receipt = caches[0].get('fixture-receipt');
    assert.strictEqual(receipt.level, payload.level);
    assert.strictEqual(receipt.group, payload.group);
    assert.strictEqual(receipt.eventName, payload.eventName);
    assert.deepStrictEqual(Object.keys(receipt).sort(), ['alarmId', 'eventName', 'group', 'level']);
    payload.level = levels.URGENT;
    payload.group = 'changed-after-send';
    payload.eventName = 'changed-after-send';
    push.emitNotification(notification());
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(await push.pushoverAck({receipt: 'fixture-receipt'}), true);
    assert.deepStrictEqual(acknowledgements, [[levels.WARN, 'fixture-group', 420000, undefined]]);
    assert.strictEqual(await push.pushoverAck({receipt: 'fixture-receipt'}), false);
    assert.strictEqual(await push.pushoverAck({}), false);
  });

  it('snapshots receipt fields before asynchronous multi-recipient responses', async function () {
    let complete;
    ctx.pushover.send = (notify, callback) => { complete = callback; };
    const push = initialize(env, ctx, caches);
    const payload = notification();
    push.emitNotification(payload);
    payload.level = levels.URGENT;
    payload.group = 'changed-in-flight';
    payload.eventName = 'changed-in-flight';
    complete(null, JSON.stringify({receipt: 'first-recipient'}));
    complete(null, JSON.stringify({receipt: 'second-recipient'}));
    for (const receipt of ['first-recipient', 'second-recipient']) {
      assert.strictEqual(await push.pushoverAck({receipt}), true);
      assert.deepStrictEqual(acknowledgements.pop(), [levels.WARN, 'fixture-group', 420000, undefined]);
      assert.strictEqual(await push.pushoverAck({receipt}), false);
    }
  });

  for (const provider of ['pushover', 'maker']) {
    it('extends the dispatched key when a reused payload changes during ' + provider + ' send', function () {
      const callbacks = [];
      delete ctx.pushover;
      ctx[provider] = provider === 'pushover'
        ? {send(notify, callback) { sent.push(notify.key); callbacks.push(callback); }}
        : {sendEvent(event, callback) { sent.push(event); callbacks.push(callback); }};
      const push = initialize(env, ctx, caches);
      const payload = notification();
      push.emitNotification(payload);
      payload.notifyhash = 'second-key';
      push.emitNotification(payload);
      // The first request succeeds after the second request fails. Only the
      // first key should gain the longer suppression interval.
      callbacks[1](new Error('second request failed'));
      now += 1000;
      callbacks[0](null, '{}');
      now += 29001;
      push.emitNotification(notification());
      assert.strictEqual(sent.length, 2, 'Successful first key remains suppressed');
      push.emitNotification(Object.assign(notification(), {notifyhash: 'second-key'}));
      assert.strictEqual(sent.length, 3, 'Failed second key can retry after 30 seconds');
    });
  }

  it('extends successful sends to 15 minutes and expires repeatedly', function () {
    const push = initialize(env, ctx, caches);
    for (let cycle = 1; cycle <= 2; cycle++) {
      push.emitNotification(notification());
      assert.strictEqual(sent.length, cycle);
      now += 31000;
      push.emitNotification(notification());
      assert.strictEqual(sent.length, cycle);
      now += 870001;
    }
    push.emitNotification(notification());
    assert.strictEqual(sent.length, 3);
  });

  it('retries failures only after the original short suppression interval', function () {
    ctx.pushover.send = (notify, callback) => { sent.push(notify); callback(new Error('fixture failure')); };
    const push = initialize(env, ctx, caches);
    push.emitNotification(notification());
    now += 29999;
    push.emitNotification(notification());
    assert.strictEqual(sent.length, 1);
    now += 2;
    push.emitNotification(notification());
    assert.strictEqual(sent.length, 2);
  });

  it('preserves Maker success TTL and does not cache disabled events', function () {
    delete ctx.pushover;
    ctx.maker = {sendEvent(event, callback) { sent.push(event); callback(); }};
    env.settings.isAlarmEventEnabled = () => false;
    const push = initialize(env, ctx, caches);
    push.emitNotification(notification());
    assert.strictEqual(sent.length, 0);
    assert.strictEqual(caches[1].keys().length, 0);
    env.settings.isAlarmEventEnabled = () => true;
    push.emitNotification(notification());
    now += 31000;
    push.emitNotification(notification());
    assert.strictEqual(sent.length, 1);
    now += 870001;
    push.emitNotification(notification());
    assert.strictEqual(sent.length, 2);
  });
  it('keeps failed cancellations retryable and removes successful receipts over two cycles', function () {
    let cancellations = 0, fail = true;
    ctx.pushover.cancelWithReceipt = (receipt, callback) => {
      assert.strictEqual(receipt, 'fixture-receipt');
      cancellations++;
      callback(fail ? new Error('fixture cancel failure') : null);
    };
    const push = initialize(env, ctx, caches);
    for (let cycle = 1; cycle <= 2; cycle++) {
      push.emitNotification(notification());
      fail = true;
      push.emitNotification({clear: true});
      assert.strictEqual(caches[0].keys().length, 1);
      fail = false;
      push.emitNotification({clear: true});
      assert.strictEqual(caches[0].keys().length, 0);
      push.emitNotification({clear: true});
      assert.strictEqual(cancellations, cycle * 2);
      now += 900001;
    }
  });

  function alarmFixture (deferFirst) {
    const cancelled = [];
    const callbacks = [];
    env.settings = require('../lib/settings')();
    ctx.bus = new (require('node:events').EventEmitter)();
    ctx.ddata = {lastUpdated: now};
    ctx.notifications = require('../lib/notifications')(env, ctx);
    ctx.pushover.send = function send (event, callback) {
      const id = String(sent.push(event.eventName));
      callbacks.push(function complete () { callback(null, JSON.stringify({receipt: id})); });
      if (!deferFirst || id !== '1') callbacks.at(-1)();
    };
    // Keep the cancellation outstanding while a provider callback races it.
    ctx.pushover.cancelWithReceipt = function cancel (id) { cancelled.push(id); };
    const push = initialize(env, ctx, caches);
    ctx.bus.on('notification', push.emitNotification);
    function tick (eventName, level = levels.URGENT, elapsed = 60000) {
      ctx.ddata.lastUpdated = now += elapsed;
      ctx.notifications.initRequests();
      if (eventName) ctx.notifications.requestNotify({eventName, level, title: 'test', message: 'test', plugin: {name: eventName === 'bwp' ? 'bwp' : 'simplealarms'}});
      ctx.notifications.process();
    }
    return {tick, cancelled, callbacks, push};
  }

  it('keeps a delayed emergency push live across a temporary severity change', async function lateUrgent () {
    const {tick, cancelled, callbacks, push} = alarmFixture(true);
    tick('low');
    // Respond inside the 30-second provisional delivery window.
    tick('low', levels.WARN, 5000);
    callbacks[0]();
    tick('low');
    assert.deepEqual(cancelled, []);
    assert.deepEqual(sent, ['low', 'low']);
    assert.equal(await push.pushoverAck({receipt: '1'}), true);
    ctx.bus.emit('teardown');
  });

  it('checks the current severity while preserving per-level delivery suppression', async function escalate () {
    const {tick, push} = alarmFixture();
    tick('high', levels.WARN);
    tick('high');
    assert.equal(await push.pushoverAck({receipt: '1'}), false);
    tick('high', levels.WARN);
    tick('high');
    assert.deepEqual(sent, ['high', 'high']);
    assert.equal(await push.pushoverAck({receipt: '2'}), true);
    ctx.bus.emit('teardown');
  });

  it('rejects an obsolete preview receipt while a low is active and accepts the current receipt once', async function preview () {
    const {tick, push} = alarmFixture();
    tick('bwp');
    tick('low');
    assert.deepEqual(sent, ['bwp', 'low']);
    assert.equal(await push.pushoverAck({receipt: '1'}), false);
    assert.equal(await push.pushoverAck({receipt: '2'}), true);
    assert.equal(await push.pushoverAck({receipt: '2'}), false);
    ctx.bus.emit('teardown');
  });

  for (const [from, to] of [['high', 'low'], ['low', 'high']]) {
    it('cancels ' + from + ' on replacement, then ' + to + ' on recovery', function recovery () {
      const {tick, cancelled} = alarmFixture();
      tick(from);
      tick(to);
      assert.deepEqual(cancelled, ['1']);
      tick();
      assert.deepEqual(cancelled, ['1', '2']);
      tick(from);
      assert.deepEqual(sent, [from, to, from]);
      ctx.bus.emit('teardown');
    });

    it('cancels a delayed ' + from + ' send even after the same direction returns', async function lateSend () {
      const {tick, cancelled, callbacks, push} = alarmFixture(true);
      tick(from);
      tick(to);
      tick(from);
      callbacks[0]();
      assert.deepEqual(cancelled, ['2', '1']);
      assert.equal(await push.pushoverAck({receipt: '1'}), false);
      assert.equal(await push.pushoverAck({receipt: '3'}), true);
      ctx.bus.emit('teardown');
    });
  }

  it('separates push and Maker deliveries and ignores a late high receipt after a low', async function opposite () {
    const {EventEmitter} = require('node:events');
    const maker = [];
    env.settings = require('../lib/settings')();
    ctx.bus = new EventEmitter();
    ctx.ddata = {lastUpdated: now};
    ctx.notifications = require('../lib/notifications')(env, ctx);
    ctx.pushover.send = function send (event, callback) {
      sent.push(event.eventName);
      callback(null, JSON.stringify({receipt: event.eventName}));
    };
    ctx.pushover.cancelWithReceipt = function cancel (id, callback) { callback(null, {}); };
    ctx.maker = {
      sendEvent (event, callback) { maker.push(event.name); callback(); }
      , sendAllClear (event, callback) { maker.push('clear'); callback(); }
    };
    const push = initialize(env, ctx, caches);
    ctx.bus.on('notification', push.emitNotification);
    for (const eventName of ['high', 'high', 'low', 'low']) {
      ctx.ddata.lastUpdated = now += 60000;
      ctx.notifications.initRequests();
      ctx.notifications.requestNotify({eventName, level: levels.URGENT, title: 'test', message: 'test', plugin: {name: 'simplealarms'}});
      ctx.notifications.process();
    }
    assert.deepEqual(sent, ['high', 'low']);
    assert.deepEqual(maker, sent);
    await push.pushoverAck({receipt: 'high'});
    assert.deepEqual(maker, sent);
    await push.pushoverAck({receipt: 'low'});
    assert.deepEqual(maker, ['high', 'low', 'clear']);
    ctx.bus.emit('teardown');
  });

  it('preserves actual snooze selection for high, low and plugin alarms', async function () {
    // Keep these custom durations out of the shared server environment.
    const settings = require('../lib/settings')();
    Object.assign(settings, {alarmHigh: true, alarmLow: true, alarmUrgentHigh: true, alarmUrgentLow: true,
      alarmHighMins: [11], alarmLowMins: [13], alarmUrgentHighMins: [17], alarmUrgentLowMins: [19],
      alarmWarnMins: [23], alarmUrgentMins: [29]});
    env.settings = settings;
    const push = initialize(env, ctx, caches);
    for (const [eventName, level, minutes] of [['high', levels.WARN, 11], ['low', levels.WARN, 13],
      ['high', levels.URGENT, 17], ['low', levels.URGENT, 19], ['fixture', levels.WARN, 23], ['fixture', levels.URGENT, 29]]) {
      const payload = Object.assign(notification(), {eventName, level, notifyhash: eventName + level});
      push.emitNotification(payload);
      payload.eventName = 'mutated';
      assert.strictEqual(await push.pushoverAck({receipt: 'fixture-receipt'}), true);
      assert.deepStrictEqual(acknowledgements.pop(), [level, 'fixture-group', minutes * 60000, eventName === 'fixture' ? undefined : eventName]);
    }
  });

  it('expires receipt acknowledgements after an hour over two cycles', async function () {
    const push = initialize(env, ctx, caches);
    for (let cycle = 0; cycle < 2; cycle++) {
      push.emitNotification(notification());
      now += 3600001;
      assert.strictEqual(await push.pushoverAck({receipt: 'fixture-receipt'}), false);
    }
    assert.strictEqual(sent.length, 2);
    assert.deepStrictEqual(acknowledgements, []);
  });

  it('releases cached values, timers and notification listeners on teardown over two cycles', async function () {
    const {EventEmitter} = require('node:events');
    ctx.bus = new EventEmitter();
    const originalSet = global.setTimeout, originalClear = global.clearTimeout;
    const originalInterval = global.setInterval, originalClearInterval = global.clearInterval;
    const pending = new Set();
    global.setTimeout = global.setInterval = function () { const handle = {unref() {return this;}}; pending.add(handle); return handle; };
    global.clearTimeout = handle => pending.delete(handle);
    global.clearInterval = global.clearTimeout;
    try {
      for (let cycle = 0; cycle < 2; cycle++) {
        const push = initialize(env, ctx, caches);
        ctx.bus.on('notification', push.emitNotification);
        push.emitNotification(notification());
        assert.equal(pending.size, 2, 'Two cache housekeeping timers');
        assert.equal(caches[cycle * 2].keys().length, 1);
        ctx.bus.emit('teardown');
        ctx.bus.emit('teardown');
        assert.equal(pending.size, 0, 'Teardown cancels both housekeeping timers');
        assert.equal(ctx.bus.listenerCount('notification'), 0);
        assert.equal(ctx.bus.listenerCount('teardown'), 0);
        for (const cache of caches) assert.equal(cache.keys().length, 0);
        push.emitNotification(notification());
        assert.equal(sent.length, cycle + 1, 'Closed instance cannot send again');
        assert.equal(await push.pushoverAck({receipt: 'fixture-receipt'}), false);
      }
    } finally {
      global.setTimeout = originalSet; global.clearTimeout = originalClear;
      global.setInterval = originalInterval; global.clearInterval = originalClearInterval;
    }
  });

  it('ignores provider completions arriving after teardown without retaining receipts', async function () {
    const {EventEmitter} = require('node:events');
    ctx.bus = new EventEmitter();
    const pending = [];
    ctx.pushover.send = (notify, callback) => { sent.push(notify); pending.push(callback); };
    for (let cycle = 0; cycle < 2; cycle++) {
      const push = initialize(env, ctx, caches);
      push.emitNotification(notification());
      ctx.bus.emit('teardown');
      // Closed services must neither parse nor retain late provider responses.
      assert.doesNotThrow(() => pending[cycle](null, 'late-invalid-json'));
      pending[cycle](null, JSON.stringify({receipt: 'late-fixture-receipt'}));
      assert.equal(await push.pushoverAck({receipt: 'late-fixture-receipt'}), false);
      assert.deepStrictEqual(acknowledgements, []);
      for (const cache of caches) assert.equal(cache.keys().length, 0);
    }
  });

});
