'use strict';

// A slow Pushover answer still carries the receipt that ties the phone's
// acknowledgement to the alarm. Real client, plugin and pushnotify; the network
// and the clock are stand-ins.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const {EventEmitter} = require('events');
const {createRequire} = require('module');
const levels = require('../lib/levels');

function load(relative, globals, overrides) {
  const filename = path.resolve(__dirname, relative);
  const localRequire = createRequire(filename);
  const sandbox = {module: {exports: {}}, console: {info() {}, warn() {}, error() {}}, ...globals,
    require: name => Object.prototype.hasOwnProperty.call(overrides, name) ? overrides[name] : localRequire(name)};
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, {filename});
  return sandbox.module.exports;
}

describe('Pushover slow answer', function () {
  let now, originalNow, timers, requests, delay, bus, acknowledgements, pushnotify;

  function setTimer(fn, ms) {
    const timer = {fn, due: now + ms};
    timers.add(timer);
    return timer;
  }

  function advance(ms) {
    const end = now + ms;
    for (;;) {
      const [next] = [...timers].filter(timer => timer.due <= end).sort((a, b) => a.due - b.due);
      if (!next) break;
      timers.delete(next);
      now = next.due;
      next.fn();
    }
    now = end;
  }

  // Answers each request after `delay` ms, or never when `delay` is null.
  function request(options, onResponse) {
    const sent = new EventEmitter();
    sent.destroy = () => { sent.destroyed = true; };
    sent.end = () => {
      requests.push(sent);
      if (delay === null) return;
      setTimer(() => {
        if (sent.destroyed) return;
        const response = new EventEmitter();
        response.statusCode = 200;
        onResponse(response);
        response.emit('data', Buffer.from('{"status":1,"receipt":"fixture-receipt"}'));
        response.emit('end');
      }, delay);
    };
    return sent;
  }

  beforeEach(function () {
    now = 1700000000000; originalNow = Date.now; Date.now = () => now;
    timers = new Set(); requests = []; acknowledgements = []; bus = new EventEmitter();
    const env = {extendedSettings: {pushover: {apiToken: 'fixture-token', userKey: 'fixture-user'}},
      settings: {isAlarmEventEnabled: () => true, snoozeFirstMinsForAlarmEvent: () => 15}};
    const ctx = {levels, bus, notifications: {currentAlarmId: () => 1,
      ackFromClient: (...args) => { acknowledgements.push(args); return true; }}};
    const Client = load('../lib/server/pushover-client.js',
      {URLSearchParams, Buffer, queueMicrotask, setTimeout: setTimer, clearTimeout: timer => timers.delete(timer)},
      {'node:https': {request}});
    ctx.pushover = load('../lib/plugins/pushover.js', {}, {'../server/pushover-client': Client})(env, ctx);
    pushnotify = load('../lib/server/pushnotify.js', {}, {})(env, ctx);
  });

  afterEach(function () {
    bus.emit('teardown');
    Date.now = originalNow;
  });

  function alarm() {
    pushnotify.emitNotification({level: levels.URGENT, title: 'Fixture', message: 'Fixture message',
      group: 'default', eventName: 'low', plugin: {name: 'simplealarms'}});
  }

  for (const answerAfter of [12000, 29000]) {
    it('keeps the receipt of an answer after ' + answerAfter / 1000 + ' s, snoozes and does not send again', async function () {
      delay = answerAfter;
      alarm();
      advance(answerAfter);
      // Past the 30 s marker set at send time: only an accepted answer extends it.
      advance(60000 - answerAfter);
      alarm();
      assert.strictEqual(requests.length, 1);
      assert.strictEqual(await pushnotify.pushoverAck({receipt: 'fixture-receipt'}), true);
      assert.strictEqual(acknowledgements.length, 1);
    });
  }

  it('ends a request that is never answered, at 30 s', async function () {
    delay = null;
    alarm();
    advance(29999);
    assert.ok(!requests[0].destroyed);
    advance(1);
    assert.ok(requests[0].destroyed);
    assert.strictEqual(timers.size, 0);
    assert.strictEqual(await pushnotify.pushoverAck({receipt: 'fixture-receipt'}), false);
    // No receipt, so the alarm is sent again once the 30 s marker lapses.
    advance(1000);
    alarm();
    assert.strictEqual(requests.length, 2);
  });
});
