'use strict';

// The selected role's private notification state. It lives apart from
// lib/notifications.js so the browser bundle, which loads that module, does not carry it.
const init = require('../notifications');
const sharedSnoozes = require('../shared-snoozes');
const alarmDirection = require('../alarm-direction');

// Trusted selected-role capability. State is private producer state, never browser
// payload or plugin authority. The default factory and its clock are unchanged.
// State: {alarms, active, nextAlarmId}; an alarm row is one timer of
// (level, group, direction), an active row the delivered alarm of a group
// that ackFromClient checks.
const ALARM_FIELDS = ['level', 'group', 'direction', 'lastAckTime', 'silenceTime', 'automaticUntil', 'lastEmitTime'];
const ACTIVE_FIELDS = ['group', 'id', 'level', 'eventName', 'isAnnouncement', 'obsolete'];
module.exports = function privateState (env, ctx, options) {
  if (!options || typeof options.clock !== 'function' ||
      !Number.isSafeInteger(options.maxRows) || options.maxRows < 1 ||
      !Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1) {
    throw new TypeError('Explicit bounded private notification state required');
  }
  function instant (value) {
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Invalid notification state time');
    return value;
  }
  function invalid () { throw new TypeError('Invalid notification state row'); }
  function plain (row, fields) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some(key => !fields.includes(key))) invalid();
  }
  function group (value) {
    if (typeof value !== 'string' || !value.length || Buffer.byteLength(value) > 512) invalid();
  }
  function level (value) {
    if (!Number.isSafeInteger(value) || value < -3 || value > 2) invalid();
  }
  function validate (state) {
    if (!state || typeof state !== 'object' || Array.isArray(state) || !Array.isArray(state.alarms) || !Array.isArray(state.active) ||
        Object.keys(state).some(key => !['alarms', 'active', 'nextAlarmId'].includes(key)) ||
        state.alarms.length > options.maxRows || state.active.length > options.maxRows ||
        Buffer.byteLength(JSON.stringify(state)) > options.maxBytes) throw new Error('NOTIFICATION_STATE_BOUND');
    instant(state.nextAlarmId);
    var keys = new Set();
    state.alarms.forEach(function (row) {
      plain(row, ALARM_FIELDS); level(row.level); group(row.group);
      if (row.direction !== undefined && alarmDirection(row.direction) === undefined) invalid();
      instant(row.lastAckTime); instant(row.silenceTime); instant(row.lastAckTime + row.silenceTime); instant(row.automaticUntil);
      if (row.lastEmitTime !== undefined) instant(row.lastEmitTime);
      var key = sharedSnoozes.key(row.level, row.group, row.direction);
      if (keys.has(key)) throw new TypeError('Duplicate notification state row');
      keys.add(key);
    });
    var groups = new Set();
    state.active.forEach(function (row) {
      plain(row, ACTIVE_FIELDS); group(row.group); level(row.level);
      if (!Number.isSafeInteger(row.id) || row.id < 1 || row.id > state.nextAlarmId) invalid();
      if (row.eventName !== undefined && (typeof row.eventName !== 'string' || Buffer.byteLength(row.eventName) > 64)) invalid();
      if (row.isAnnouncement !== undefined && typeof row.isAnnouncement !== 'boolean') invalid();
      if (row.obsolete !== undefined && typeof row.obsolete !== 'boolean') invalid();
      if (groups.has(row.group)) throw new TypeError('Duplicate notification state row');
      groups.add(row.group);
    });
    return JSON.parse(JSON.stringify(state));
  }
  var capability;
  var notifications = init(env, ctx, {
    clock: function () { return instant(options.clock()); }, instant, validate,
    restore: function (Alarm) {
      var state = validate(options.state || {alarms: [], active: [], nextAlarmId: 0});
      var alarms = Object.create(null);
      state.alarms.forEach(function (row) {
        var display = row.group === 'default' ? ctx.levels.toDisplay(row.level) : row.group + ':' + row.level;
        var alarm = Object.assign(new Alarm(row.level, row.group, display), row);
        delete alarm.direction;
        alarms[sharedSnoozes.key(row.level, row.group, row.direction)] = alarm;
      });
      return {alarms, active: state.active, nextAlarmId: state.nextAlarmId};
    },
    bind: function (value) { capability = value; }
  });
  return Object.freeze({notifications, snapshot: capability.snapshot, decideAt: capability.decideAt, ackAt: capability.ackAt});
};
