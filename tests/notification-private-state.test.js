'use strict';
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const make = {privateState: require('../lib/tenant-notifications/private-state')};
const levels = require('../lib/levels');
const env = require('../lib/server/tenant-app/environment')({settings: {}});

describe('private bounded shipping notification state', function () {
  let now, owned;
  beforeEach(function () { now = Date.UTC(2026, 10, 6, 12); owned = []; });
  afterEach(function () { owned.forEach(value => value.bus.emit('teardown')); });
  function service (state) {
    const bus = new EventEmitter(), emitted = [], ddata = {lastUpdated: now};
    bus.on('notification', row => emitted.push(structuredClone(row)));
    const value = {bus, emitted, ddata, ...make.privateState(env, {bus, levels, ddata}, {
      clock: () => now, state, maxRows: 20, maxBytes: 10000
    })};
    owned.push(value); return value;
  }
  function notify (value, snooze = false) {
    value.ddata.lastUpdated = now; value.notifications.initRequests();
    value.notifications.requestNotify({level: 1, group: 'default', title: 'Synthetic alarm', message: 'Synthetic', plugin: {name: 'synthetic'}});
    if (snooze) value.notifications.requestSnooze({level: 1, title: 'Synthetic snooze', message: 'Synthetic', lengthMills: 1000});
    value.notifications.process();
  }
  function alarm (value, level, eventName) {
    value.ddata.lastUpdated = now; value.notifications.initRequests();
    value.notifications.requestNotify({level, group: 'default', title: 'Synthetic alarm', message: 'Synthetic', plugin: {name: 'synthetic'}, eventName});
    value.notifications.process();
  }
  const row = (value, level, direction) => value.snapshot().alarms.find(r => r.level === level && r.direction === direction);
  it('restores actual producer provenance and emits exactly the legacy normal-condition clear', function () {
    const first = service(); notify(first); assert.equal(first.emitted.length, 1);
    const restarted = service(first.snapshot()); now++;
    restarted.notifications.initRequests(); restarted.notifications.process();
    assert.deepEqual(restarted.emitted, [{clear: true, title: 'All Clear', message: "Auto ack'd alarm(s)", group: 'default', eventName: undefined}]);
    const afterClear = service(restarted.snapshot()); now++;
    afterClear.notifications.initRequests(); afterClear.notifications.process();
    assert.deepEqual(afterClear.emitted, [], 'NOTIFICATION_PRIVATE_CLEAR_ONCE');
  });
  it('retains the plugin snooze timer across cycles and recreation and refuses a human ACK with no active alarm', function () {
    const first = service(); notify(first, true);
    const initial = row(first, 1); assert.equal(initial.automaticUntil, now + 1000);
    now += 100; const restored = service(first.snapshot()); notify(restored, true);
    assert.equal(restored.decideAt(1, 'default', 1800000, undefined, now), null, 'the snoozed alarm is not active');
    assert.deepEqual(row(restored, 1), initial, 'NOTIFICATION_PRIVATE_ORIGINAL_EXPIRY');
    assert.deepEqual(restored.emitted, [], 'NOTIFICATION_PRIVATE_ACTIVE_ACK_IGNORED');
    now = initial.automaticUntil; notify(restored);
    assert.equal(restored.emitted.length, 0, 'legacy emission equality remains suppressed');
    now++; notify(restored); assert.equal(restored.emitted.length, 1);
  });
  it('applies a persisted ACK at its original time and covers the warning of the same direction', function () {
    const first = service(); const at = now; now += 100;
    assert.equal(first.ackAt(2, 'default', 1000, '', at), true);
    const state = first.snapshot().alarms; assert.equal(state.length, 2);
    assert.ok(state.every(r => r.lastAckTime === at && r.silenceTime === 1000 && r.direction === undefined));
    assert.deepEqual(first.emitted, [{clear: true, title: 'All Clear', message: "default - Urgent was ack'd", group: 'default', eventName: undefined}]);
    assert.equal(first.ackAt(2, 'default', 2000, '', at + 1), false); assert.equal(first.emitted.length, 1);
  });
  it('keeps high and low snoozes apart: an acknowledged high never silences a low', function () {
    const value = service(); alarm(value, 1, 'high');
    assert.deepEqual(value.decideAt(1, 'default', 600000, 'high', now), {level: 1, direction: 'high', duration: 600000});
    const restored = service(value.snapshot()); now += 1000;
    alarm(restored, 1, 'low');
    assert.equal(restored.emitted.filter(r => !r.clear && r.eventName === 'low').length, 1, 'NOTIFICATION_PRIVATE_DIRECTION');
    alarm(restored, 1, 'high');
    assert.equal(restored.emitted.filter(r => !r.clear && r.eventName === 'high').length, 0, 'the high stays snoozed');
  });
  it('refuses an ACK of another level, the other direction or past the snooze choices', function () {
    const value = service(); alarm(value, 1, 'low');
    assert.equal(value.decideAt(2, 'default', 600000, undefined, now), null, 'level');
    assert.equal(value.decideAt(1, 'default', 600000, 'high', now), null, 'direction');
    assert.equal(value.decideAt(1, 'default', 121 * 60000, undefined, now), null, 'duration');
    assert.deepEqual(value.decideAt(1, 'default', undefined, undefined, now), {level: 1, direction: 'low', duration: 1800000});
  });
  it('extends a shorter warning snooze of the same direction to an urgent ACK, never shortening one', function () {
    const value = service(); alarm(value, 1, 'high');
    assert.ok(value.decideAt(1, 'default', 30 * 60000, 'high', now));
    now += 1000; alarm(value, 2, 'high');
    assert.ok(value.decideAt(2, 'default', 120 * 60000, 'high', now));
    const warning = row(value, 1, 'high'), urgent = row(value, 2, 'high');
    assert.equal(warning.lastAckTime + warning.silenceTime, urgent.lastAckTime + urgent.silenceTime, 'NOTIFICATION_PRIVATE_URGENT_EXTENDS_WARNING');
    assert.equal(row(value, 1, 'low'), undefined, 'the low warning is untouched');
  });
  it('refuses malformed unbounded private state and fences snapshot publication after teardown', function () {
    const empty = {alarms: [], active: [], nextAlarmId: 0};
    assert.throws(() => service({...empty, alarms: [{level: 2, group: 'default', lastAckTime: 1, silenceTime: -1, automaticUntil: 0}]}), /state time/);
    assert.throws(() => service({...empty, alarms: Array.from({length: 21}, () => ({}))}), /STATE_BOUND/);
    assert.throws(() => service({...empty, alarms: [{level: 2, group: 'default', lastAckTime: 1, silenceTime: 1, automaticUntil: 0, injected: true}]}), /state row/);
    assert.throws(() => service({...empty, alarms: [{level: 2, group: 'default', direction: 'sideways', lastAckTime: 1, silenceTime: 1, automaticUntil: 0}]}), /state row/);
    assert.throws(() => service({...empty, active: [{group: 'default', id: 1, level: 1}]}), /state row/, 'an active id past nextAlarmId');
    assert.throws(() => service([]), /STATE_BOUND/, 'the earlier list shape is not private state');
    const first = service(); first.bus.emit('teardown'); assert.throws(() => first.snapshot(), /STATE_CLOSED/);
  });
});
