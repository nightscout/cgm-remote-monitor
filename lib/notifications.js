'use strict';

const sharedSnoozes = require('./shared-snoozes');
const alarmDirection = require('./alarm-direction');

var THIRTY_MINUTES = 30 * 60 * 1000;

var Alarm = function(level, group, label) {
  this.level = level;
  this.group = group;
  this.label = label;
  this.silenceTime = THIRTY_MINUTES;
  this.lastAckTime = 0;
  this.automaticUntil = 0;
};

function init (env, ctx, privateOptions) {
  // Snoozes and pending requests belong to this service, not the module cache.
  var alarms = {};
  // Only a server-emitted event can authorise a client snooze. Keep the
  // event type without retaining the notification payload or its plugin graph.
  const active = new Map();
  // Multitenant private state (privateState below) never shares snoozes
  // through MongoDB: its producer state is already tenant-wide (C2(8)).
  const sharing = ctx.alarmStorage && !privateOptions ? sharedSnoozes.create(env, ctx, maximumDuration) : null;
  let nextAlarmId = 0;
  // A single site reads the wall clock. Private state reads its injected
  // clock, or the original time of a persisted ACK while it is applied.
  let pinned;
  const now = privateOptions ? function privateNow () { return pinned !== undefined ? pinned : privateOptions.clock(); } : Date.now;

  // A provider can respond after recovery or even after the same alarm
  // returns. Keep the delivery identity on the server, off the wire.
  notifications.currentAlarmId = function currentAlarmId (notify) {
    const event = active.get(notify.group);
    // A warning and urgent alert can belong to one continuous episode.
    // ackFromClient separately requires the current severity at ack time.
    if (event && event.eventName === notify.eventName) return event.id;
  };
  var closed = false;
  if (privateOptions) {
    const restored = privateOptions.restore(Alarm);
    alarms = restored.alarms;
    restored.active.forEach(function (event) { active.set(event.group, event); });
    nextAlarmId = restored.nextAlarmId;
  }

  function notifications () {
    return notifications;
  }

  function getAlarm (level, group, eventName) {
    if (closed) return;
    const key = sharedSnoozes.key(level, group, eventName);
    var alarm = alarms[key];
    if (!alarm) {
      var display = group === 'default' ? ctx.levels.toDisplay(level) : group + ':' + level;
      alarm = new Alarm(level, group, display);
      alarms[key] = alarm;
    }

    return alarm;
  }

  // Server recovery is not a user snooze. Retire only the last active
  // event, without overwriting a timer for the other direction.
  function clearActive (group, superseded = false) {
    const event = active.get(group);
    if (!event) return;
    active.delete(group);
    if (!superseded) notifications.ack(event.level, group, 1, false, event.eventName);
    const notify = {
      clear: true, title: 'All Clear', message: "Auto ack'd alarm(s)", group
      , eventName: alarmDirection(event.eventName)
    };
    if (superseded) {
      notify.superseded = true;
      notify.title = 'Alarm replaced';
      notify.message = 'A different alarm is active in this group';
    }
    ctx.bus.emit('notification', notify);
    logEmitEvent(notify);
  }

  function silenced (notify) {
    const direction = alarmDirection(notify.eventName);
    // Treatment snoozes still cover the whole group. A directional snooze
    // can only match the same direction, including its lower severity.
    const scopes = direction ? [direction, undefined] : [undefined];
    for (const scope of scopes) {
      const alarm = getAlarm(notify.level, notify.group, scope);
      if (sharing && scope === direction && alarm.sharedUntil > now()) return true;
      if (ctx.ddata.lastUpdated <= Math.max(alarm.automaticUntil, alarm.lastAckTime + alarm.silenceTime)) return true;
    }
    return false;
  }

  function emitNotification (notify) {
    const alarm = getAlarm(notify.level, notify.group, notify.eventName);
    alarm.lastEmitTime = ctx.ddata.lastUpdated;
    if (notify.level === ctx.levels.URGENT || notify.level === ctx.levels.WARN || notify.isAnnouncement) {
      const previous = active.get(notify.group);
      if (previous && previous.eventName !== notify.eventName) {
        // Stop the old delivery even on pages that ignore its replacement.
        clearActive(notify.group, true);
      }
      // Keep the episode stable across changes of severity. Delivery keys
      // already distinguish urgent alerts from warnings.
      const id = active.get(notify.group)?.id ?? ++nextAlarmId;
      active.set(notify.group, {
        id
        , group: notify.group
        , level: notify.level
        , isAnnouncement: notify.isAnnouncement
        , eventName: notify.eventName
      });
    }
    ctx.bus.emit('notification', notify);
    logEmitEvent(notify);
  }

  var requests = {};

  notifications.initRequests = function initRequests () {
    if (closed) return;
    requests = { notifies: [], snoozes: [] };
  };

  notifications.initRequests();

  /**
   * Find the first URGENT or first WARN
   * @returns a notification or undefined
   */  notifications.findHighestAlarm = function findHighestAlarm (group, eligible = () => true) {
    group = group || 'default';
    var filtered = requests.notifies.filter(function(notify) { return notify.group === group && eligible(notify); });
    return filtered.find(notify => notify.level === ctx.levels.URGENT) || filtered.find(notify => notify.level === ctx.levels.WARN);
  };
  notifications.findUnSnoozeable = function findUnSnoozeable () {
    return requests.notifies.filter(function(notify) {
      return notify.level <= ctx.levels.INFO || notify.isAnnouncement;
    });
  };
  function eligibleSnoozes (notify) {
    if (notify.isAnnouncement) return false;
    const matches = requests.snoozes.filter(function matches (snooze) {
      return snooze.group === notify.group &&
        (!snooze.eventName || snooze.eventName === notify.eventName);
    });
    if (!matches.length) return false;
    return matches.filter(function eligible (request) {
      return request.level >= notify.level;
    }).sort(function longestFirst (a, b) { return b.lengthMills - a.lengthMills; });
  }

  notifications.snoozedBy = function snoozedBy (notify) {
    const matches = eligibleSnoozes(notify);
    return matches && (matches[0] || null);
  };

  function startAutomaticSnooze (request, sendClear) {
    const { level, group, eventName, lengthMills } = request;
    const alarm = getAlarm(level, group, eventName);
    const at = now();
    // A manual timer can overlap a plugin request. A repeated heartbeat
    // must not restart the plugin timer or extend the manual choice.
    if (alarm.automaticUntil > at) return;
    alarm.automaticUntil = at + lengthMills;
    if (level === ctx.levels.URGENT) {
      const warning = getAlarm(ctx.levels.WARN, group, eventName);
      warning.automaticUntil = Math.max(warning.automaticUntil, alarm.automaticUntil);
      delete warning.lastEmitTime;
    }
    finishSnooze(alarm, eventName, sendClear);
  }

  function applySnoozes (notify, matches) {
    // A treatment can outlive its request window. Keep its group timer
    // alongside the high-only timer, with just one clear for this evaluation.
    const group = notify.group;
    const shared = matches.find(function groupWide (request) { return !request.eventName; });
    const scoped = matches.find(function directional (request) { return request.eventName; });
    if (shared) {
      logSnoozingEvent(notify, shared);
      startAutomaticSnooze(shared, true);
    }
    if (scoped) {
      logSnoozingEvent(notify, scoped);
      const previous = active.get(group);
      const changed = previous && previous.eventName !== scoped.eventName;
      if (changed) clearActive(group);
      startAutomaticSnooze(scoped, !shared && !changed);
    }
  }

  notifications.requestNotify = function requestNotify (notify) {
    if (closed) return;
    if (!Object.prototype.hasOwnProperty.call(notify, 'level') || !notify.title || !notify.message || !notify.plugin) {
      console.error(new Error('Unable to request notification, since the notify isn\'t complete: ' + JSON.stringify(notify)));
      return;
    }

    notify.group = notify.group || 'default';

    requests.notifies.push(notify);
  };

  notifications.requestSnooze = function requestSnooze (snooze) {
    if (closed) return;
    if (!snooze.level || !snooze.title || !snooze.message || !snooze.lengthMills) {
      console.error(new Error('Unable to request snooze, since the snooze isn\'t complete: ' + JSON.stringify(snooze)));
      return;
    }

    snooze.group = snooze.group || 'default';

    requests.snoozes.push(snooze);
  };
  notifications.process = function process () {
    if (closed) return;

    const groups = new Set(requests.notifies.map(n => n.group));
    for (const alarm of Object.values(alarms)) groups.add(alarm.group);
    const deferred = new Set();
    for (const group of groups) {
      const next = selectAlarm(group);
      if (!sharing || !next || !sharedSnoozes.eligible(next, ctx.levels)
          || silenced(next) || notifications.snoozedBy(next)) {
        processGroup(group, next);
        continue;
      }

      // A read may take hundreds of milliseconds. Retire the old direction
      // now. A severity change keeps its episode ID, but the previous level
      // cannot be acknowledged while we decide whether to emit the new one.
      const previous = active.get(group);
      if (previous && previous.eventName !== next.eventName) clearActive(group, true);
      else if (previous && previous.level !== next.level) previous.obsolete = true;
      deferred.add(group);
    }

    // Announcements and recovery clears never wait on an unrelated group.
    notifications.findUnSnoozeable().forEach(function eachInfo (notify) {
      if (!silenced(notify)) emitNotification(notify);
    });
    if (!sharing) return;
    if (!deferred.size) return sharing.reset();

    const evaluation = requests;
    const candidates = requests.notifies.filter(n =>
      deferred.has(n.group) && sharedSnoozes.eligible(n, ctx.levels));
    return sharing.refresh(candidates).then(function resume (rows) {
      if (closed || evaluation !== requests) return;
      for (const row of rows) {
        const levels = row.level === ctx.levels.URGENT ? [row.level, ctx.levels.WARN] : [row.level];
        for (const level of levels) {
          const alarm = getAlarm(level, row.group, row.direction);
          alarm.sharedUntil = Math.max(alarm.sharedUntil || 0, row.expiresAt.getTime());
        }
      }
      for (const group of deferred) processGroup(group, selectAlarm(group));
    });
  };

  function selectAlarm (group) {
    let highestAlarm = notifications.findHighestAlarm(group);
    // Simple and predictive plugins can disagree in one evaluation. A
    // snoozed high must not win selection over an eligible low (or vice versa).
    if (highestAlarm && alarmDirection(highestAlarm.eventName) &&
        (silenced(highestAlarm) || notifications.snoozedBy(highestAlarm))) {
      const opposite = highestAlarm.eventName === 'high' ? 'low' : 'high';
      const other = notifications.findHighestAlarm(group, notify =>
        notify.eventName === opposite && !silenced(notify) && !notifications.snoozedBy(notify));
      if (other) highestAlarm = other;
    }
    return highestAlarm;
  }

  function processGroup (group, highestAlarm) {
    if (!highestAlarm) return clearActive(group);
    const matches = eligibleSnoozes(highestAlarm);
    if (matches && matches.length) {
      applySnoozes(highestAlarm, matches);
    } else if (silenced(highestAlarm)) {
      clearActive(group);
    } else {
      emitNotification(highestAlarm);
    }
  }

  // HTTP query parameters arrive as strings. Never coerce arrays, objects,
  // empty strings or null into a duration or treat them as an omitted time.
  function integer (value) {
    if (typeof value === 'string' && /^[0-9]+$/.test(value)) return Number(value);
    return value;
  }

  function maximumDuration (event) {
    const choices = env.settings.snoozeMinsForAlarmEvent(event);
    if (!Array.isArray(choices)) return 0;
    let maximum = 0;
    for (const minutes of choices) {
      if (typeof minutes !== 'number') continue;
      const ms = minutes * 60000;
      if (Number.isSafeInteger(ms) && ms > maximum) maximum = ms;
    }
    return maximum;
  }

  // The checks of a client ACK, and the ACK when they pass: the event and
  // duration, or null. Private state decides persisted ACKs with the same.
  function clientAck (level, group, time, eventName) {
    if (closed) return null;
    const event = active.get(group);
    if (!event || event.obsolete || event.level !== integer(level)) return null;

    // Older clients omit the direction and acknowledge the current event.
    // A supplied direction is a precondition, never a selector for the limit.
    if (eventName !== undefined && eventName !== alarmDirection(event.eventName)) return null;

    const maximum = maximumDuration(event);
    const duration = time === undefined ? Math.min(THIRTY_MINUTES, maximum) : integer(time);
    if (!Number.isSafeInteger(duration) || duration <= 0 || duration > maximum) return null;
    const share = sharing && sharedSnoozes.eligible(event, ctx.levels);
    if (share && duration > sharedSnoozes.MAX_SNOOZE_MS) return null;
    if (!notifications.ack(event.level, group, duration, true, event.eventName)) return null;
    return { event, duration, maximum, share };
  }

  notifications.ackFromClient = async function ackFromClient (level, group, time, eventName) {
    const accepted = clientAck(level, group, time, eventName);
    if (!accepted) return false;
    const { event, maximum, share } = accepted;
    if (share) {
      return sharing.save(getAlarm(event.level, group, event.eventName), event.eventName, maximum);
    }
    return true;
  };

  // Client acknowledgements and short recovery clears share the manual timer.
  notifications.ack = function ack (level, group, time, sendClear, eventName) {
    if (closed) return;
    var alarm = getAlarm(level, group, eventName);
    if (!alarm) {
      console.warn('Got an ack for an unknown alarm time, level:', level, ', group:', group);
      return;
    }

    if (now() < alarm.lastAckTime + alarm.silenceTime) {
      console.warn('Alarm has already been snoozed, don\'t snooze it again, level:', level, ', group:', group);
      return;
    }

    alarm.lastAckTime = now();
    alarm.silenceTime = time ? time : THIRTY_MINUTES;
    if (level === 2) {
      // Cover warnings for the full urgent snooze even if a shorter
      // warning snooze is already running. Never shorten an existing one.
      const warning = getAlarm(1, group, eventName);
      if (warning.lastAckTime + warning.silenceTime < alarm.lastAckTime + alarm.silenceTime) {
        warning.lastAckTime = alarm.lastAckTime;
        warning.silenceTime = alarm.silenceTime;
        delete warning.lastEmitTime;
      }
    }

    finishSnooze(alarm, eventName, sendClear);
    return true;
  };

  function finishSnooze (alarm, eventName, sendClear) {
    const { level, group } = alarm;
    delete alarm.lastEmitTime;
    const direction = alarmDirection(eventName);
    const current = active.get(group);
    if (current && current.level <= level && (!direction || direction === current.eventName)) {
      active.delete(group);
    }

    if (sendClear) {
      var notify = {
        clear: true
        , title: 'All Clear'
        , message: group + ' - ' + ctx.levels.toDisplay(level) + ' was ack\'d'
        , group: group
        , eventName: direction
      };
      // When web client sends ack, this translates the websocket message into
      // an event on our internal bus.
      ctx.bus.emit('notification', notify);
      logEmitEvent(notify);
    }
  }

  if (privateOptions) privateOptions.bind({
    snapshot: function snapshot () {
      if (closed) throw new Error('NOTIFICATION_STATE_CLOSED');
      return privateOptions.validate({
        alarms: Object.entries(alarms).map(function ([key, alarm]) {
          // The key is sharedSnoozes.key(level, group, direction).
          var direction = JSON.parse(key)[2];
          var row = {level: alarm.level, group: alarm.group, lastAckTime: alarm.lastAckTime,
            silenceTime: alarm.silenceTime, automaticUntil: alarm.automaticUntil};
          if (direction !== undefined && direction !== null) row.direction = direction;
          if (alarm.lastEmitTime !== undefined) row.lastEmitTime = alarm.lastEmitTime;
          return row;
        }),
        active: Array.from(active.values(), function (event) {
          var row = {group: event.group, id: event.id, level: event.level};
          if (event.eventName !== undefined) row.eventName = event.eventName;
          if (event.isAnnouncement !== undefined) row.isAnnouncement = event.isAnnouncement;
          if (event.obsolete !== undefined) row.obsolete = event.obsolete;
          return row;
        }),
        nextAlarmId: nextAlarmId
      });
    },
    // A client ACK decided as ackFromClient decides it, at time `at`: the
    // acknowledged level, direction ('' for the whole group) and duration, or null.
    decideAt: function decideAt (level, group, time, eventName, at) {
      pinned = privateOptions.instant(at);
      try {
        const accepted = clientAck(level, group, time, eventName);
        return accepted && { level: accepted.event.level, direction: alarmDirection(accepted.event.eventName) || '', duration: accepted.duration };
      } finally { pinned = undefined; }
    },
    // A decided ACK applied at its original time (the persisted suppression row).
    ackAt: function ackAt (level, group, time, direction, at) {
      pinned = privateOptions.instant(at);
      try { return notifications.ack(level, group, time, true, direction || undefined) === true; } finally { pinned = undefined; }
    }
  });

  function ifTestModeThen (callback) {
    if (env.testMode) {
      return callback();
    } else {
      throw 'Test only function was called = while not in test mode';
    }
  }

  notifications.resetStateForTests = function resetStateForTests () {
    ifTestModeThen(function doResetStateForTests () {
      console.info('resetting notifications state for tests');
      alarms = {};
      active.clear();
      requests = {notifies: [], snoozes: []};
      sharing?.reset();
    });
  };

  notifications.getAlarmForTests = function getAlarmForTests (level, group, eventName) {
    return ifTestModeThen(function doResetStateForTests () {
      group = group || 'default';
      var alarm = getAlarm(level, group, eventName);
      console.info('got alarm for tests: ', alarm);
      return alarm;
    });
  };

  function notifyToView (notify) {
    return {
      level: ctx.levels.toDisplay(notify.level)
      , title: notify.title
      , message: notify.message
      , group: notify.group
      , plugin: notify.plugin ? notify.plugin.name : '<none>'
      , debug: notify.debug
    };
  }

  function snoozeToView (snooze) {
    return {
      level: ctx.levels.toDisplay(snooze.level)
      , title: snooze.title
      , message: snooze.message
      , group: snooze.group
    };
  }

  function logEmitEvent (notify) {
    var type = notify.level >= ctx.levels.WARN ? 'ALARM' : (notify.clear ? 'ALL CLEAR' : 'NOTIFICATION');
    console.info([
      logTimestamp() + '\tEMITTING ' + type + ':'
      , '  ' + JSON.stringify(notifyToView(notify))
    ].join('\n'));
  }

  function logSnoozingEvent (highestAlarm, snoozedBy) {
    console.info([
      logTimestamp() + '\tSNOOZING ALARM:'
      , '  ' + JSON.stringify(notifyToView(highestAlarm))
      , '  BECAUSE:'
      , '    ' + JSON.stringify(snoozeToView(snoozedBy))
    ].join('\n'));
  }

  //TODO: we need a common logger, but until then...
  function logTimestamp () {
    return (new Date).toISOString();
  }

  if (ctx.bus) ctx.bus.once('teardown', function closeNotifications () {
    closed = true;
    alarms = {};
    active.clear();
    requests = {notifies: [], snoozes: []};
  });

  return notifications();
}

module.exports = init;

// Trusted selected-role capability. State is private producer state, never browser
// payload or plugin authority. The default factory and its clock are unchanged.
// State: {alarms, active, nextAlarmId}; an alarm row is one timer of
// (level, group, direction), an active row the delivered alarm of a group
// that ackFromClient checks.
const ALARM_FIELDS = ['level', 'group', 'direction', 'lastAckTime', 'silenceTime', 'automaticUntil', 'lastEmitTime'];
const ACTIVE_FIELDS = ['group', 'id', 'level', 'eventName', 'isAnnouncement', 'obsolete'];
module.exports.privateState = function privateState (env, ctx, options) {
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
