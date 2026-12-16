'use strict';

const direction = require('./alarm-direction');

function key (level, group, eventName) {
  return JSON.stringify([level, group || 'default', direction(eventName)]);
}

const MAX_SNOOZE_MS = 24 * 60 * 60 * 1000;

function eligible (event, levels) {
  return !event.isAnnouncement && event.group !== 'Announcement'
    && typeof event.group === 'string' && event.group.length > 0 && event.group.length <= 64
    && (event.level === levels.WARN || event.level === levels.URGENT);
}

// Limit the wait even when no connection is available. The driver also gets
// this deadline so that timed-out operations do not pile up in the pool.
async function bounded (operation, timeout) {
  let timer;
  try {
    return await Promise.race([operation(), new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Snooze storage timeout')), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function create (env, ctx, maximumDuration) {
  const {WARN, URGENT} = ctx.levels;
  const timeout = env.alarm_refresh_timeout_ms || 500;
  let deadline = 0;

  function keysFor (events) {
    const keys = new Set();
    for (const {level, group, eventName} of events) {
      keys.add(key(level, group, eventName));
      if (level === WARN) keys.add(key(URGENT, group, eventName));
    }
    return keys;
  }

  function valid (row, keys, now) {
    if (!row || row.snoozeVersion !== 1 || !keys.has(row._id)) return false;
    const {level, group, direction: eventName, lastAckTime, silenceTime, expiresAt} = row;
    return typeof group === 'string' && group.length > 0 && (level === WARN || level === URGENT)
      && (eventName === null || direction(eventName) === eventName)
      && row._id === key(level, group, eventName)
      && Number.isSafeInteger(lastAckTime) && lastAckTime > 0 && lastAckTime <= now + 60000
      && Number.isSafeInteger(silenceTime) && silenceTime > 0 && silenceTime <= MAX_SNOOZE_MS
      && silenceTime <= maximumDuration({level, eventName})
      && expiresAt instanceof Date && expiresAt.getTime() === lastAckTime + silenceTime && expiresAt > now;
  }

  // Even an outstanding read can predate an acknowledgement. Start a fresh
  // batch for each evaluation, but do not let overlapping evaluations keep
  // postponing an alarm when the database is slow.
  async function refresh (events) {
    const keys = keysFor(events);
    const start = Date.now();
    if (!deadline) deadline = start + timeout;
    const remaining = Math.min(timeout, deadline - start);
    if (remaining <= 0) {
      deadline = 0;
      return [];
    }
    const current = deadline;
    try {
      const rows = await bounded(() => ctx.alarmStorage.getSnoozes([...keys]), remaining);
      const now = Date.now();
      return rows.filter(row => valid(row, keys, now));
    } catch {
      console.warn('Could not read shared alarm snoozes. Using local alarms.');
      return [];
    } finally {
      if (deadline === current) deadline = 0;
    }
  }

  async function save (alarm, eventName) {
    const {level, group, lastAckTime, silenceTime} = alarm;
    try {
      await bounded(() => ctx.alarmStorage.setSnooze(level, group, lastAckTime, silenceTime, direction(eventName) || null), timeout);
      return true;
    } catch {
      console.warn('Could not confirm shared alarm snooze. Local snooze applied.');
      return null;
    }
  }

  return {refresh, save};
}

module.exports = {create, eligible, key, MAX_SNOOZE_MS};
