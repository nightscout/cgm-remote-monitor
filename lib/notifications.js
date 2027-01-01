'use strict';

const alarmDirection = require('./alarm-direction');
const times = require('./times');

var THIRTY_MINUTES = 30 * 60 * 1000;

// One timer per (level, group, direction). Private state persists the same key.
function alarmKey (level, group, eventName) {
  return JSON.stringify([level, group || 'default', alarmDirection(eventName)]);
}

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
    const key = alarmKey(level, group, eventName);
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
  notifications.process = function process (sbx) {
    if (closed) return;

    const groups = new Set(requests.notifies.map(n => n.group));
    for (const alarm of Object.values(alarms)) groups.add(alarm.group);
    for (const group of groups) processGroup(group, selectAlarm(group), sbx);

    // Announcements and recovery clears never wait on an unrelated group.
    notifications.findUnSnoozeable().forEach(function eachInfo (notify) {
      if (!silenced(notify)) emitNotification(notify);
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

  // The glucose plugins also request nothing when they cannot judge the last
  // reading: it is 10 minutes old, shown as LOW (39) or an error code.
  function glucoseUnknown (sbx, alarm) {
    const last = sbx && sbx.lastSGVEntry();
    if (!last) return false;
    if (!(last.mgdl >= 39) || sbx.time - last.mills >= times.mins(10).msecs) return true;
    // The first reading after a gap has no forecast for predictive alarms yet.
    // Like LOW, it can only hold an alarm of its own side.
    const ar2 = sbx.properties.ar2;
    if (last.mgdl > 39 && (!ar2 || ar2.forecast.predicted.length)) return false;
    const { bgTargetBottom, bgTargetTop } = env.settings.thresholds;
    if (last.mgdl > bgTargetTop) return alarm.eventName !== 'low';
    return last.mgdl < bgTargetBottom && (!alarm.eventName || alarm.eventName === 'low');
  }

  function processGroup (group, highestAlarm, sbx) {
    // Unknown glucose is not a recovery. Hold the active alarm, without
    // sending it again, until a reading decides or a snooze ends it.
    const alarm = !highestAlarm && group === 'default' && active.get(group);
    const held = alarm && glucoseUnknown(sbx, alarm) && alarm;
    if (!highestAlarm && !held) return clearActive(group);
    const matches = eligibleSnoozes(highestAlarm || held);
    if (matches && matches.length) {
      applySnoozes(highestAlarm || held, matches);
    } else if (held) {
      return;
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
    if (!event || event.level !== integer(level)) return null;

    // Older clients omit the direction and acknowledge the current event.
    // A supplied direction is a precondition, never a selector for the limit.
    if (eventName !== undefined && eventName !== alarmDirection(event.eventName)) return null;

    const maximum = maximumDuration(event);
    const duration = time === undefined ? Math.min(THIRTY_MINUTES, maximum) : integer(time);
    if (!Number.isSafeInteger(duration) || duration <= 0 || duration > maximum) return null;
    if (!notifications.ack(event.level, group, duration, true, event.eventName)) return null;
    return { event, duration, maximum };
  }

  notifications.ackFromClient = function ackFromClient (level, group, time, eventName) {
    return clientAck(level, group, time, eventName) !== null;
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
          // The key is alarmKey(level, group, direction).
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
module.exports.alarmKey = alarmKey;
