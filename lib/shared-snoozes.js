'use strict';

const direction = require('./alarm-direction');

function key (level, group, eventName) {
  return JSON.stringify([level, group || 'default', direction(eventName)]);
}

const CLOCK_SKEW_MS = 60000;
const MAX_SNOOZE_MS = 24 * 60 * 60 * 1000;

function eligible (event, levels) {
  return !event.isAnnouncement && event.group !== 'Announcement'
    && typeof event.group === 'string' && event.group.length > 0 && event.group.length <= 64
    && (event.level === levels.WARN || event.level === levels.URGENT);
}

// The service owns the identity and policy. Storage applies both in a
// single conditional write, including when two servers acknowledge at once.
function snoozeWrite ({level, group = 'default', lastAckTime, silenceTime}, eventName, maximum) {
  const record = {
    _id: key(level, group, eventName)
    , snoozeVersion: 1
    , level
    , group
    , direction: direction(eventName) || null
    , lastAckTime
    , silenceTime
    , expiresAt: new Date(lastAckTime + silenceTime)
  };
  return {
    record
    , maxDuration: Math.min(maximum, MAX_SNOOZE_MS)
    , latestAck: Date.now() + CLOCK_SKEW_MS
  };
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
  let pending;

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
      && Number.isSafeInteger(lastAckTime) && lastAckTime > 0 && lastAckTime <= now + CLOCK_SKEW_MS
      && Number.isSafeInteger(silenceTime) && silenceTime > 0 && silenceTime <= MAX_SNOOZE_MS
      && silenceTime <= maximumDuration({level, eventName})
      && expiresAt instanceof Date && expiresAt.getTime() === lastAckTime + silenceTime && expiresAt > now;
  }

  function reset () {
    pending = null;
  }

  // Never reuse a miss. Give each new read its full timeout, even if an
  // older read is about to finish. If a read actually times out, release
  // overlapping evaluations of the same keys so a stalled database cannot
  // indefinitely postpone an alarm. Keep confirmed hits across the overlap.
  async function refresh (events) {
    const keys = keysFor(events);
    if (!pending || keys.size !== pending.keys.size || ![...keys].every(k => pending.keys.has(k))) {
      pending = {keys, waiting: 0, hits: new Map(), timeout: Promise.withResolvers()};
    }
    const batch = pending;
    batch.waiting++;
    let timer;
    try {
      timer = setTimeout(batch.timeout.resolve, timeout, null);
      const rows = await Promise.race([ctx.alarmStorage.getSnoozes([...keys]), batch.timeout.promise]);
      if (!rows) throw new Error('Snooze storage timeout');
      const now = Date.now();
      for (const row of rows) {
        if (!valid(row, keys, now)) continue;
        const prior = batch.hits.get(row._id);
        if (!prior || prior.expiresAt < row.expiresAt) batch.hits.set(row._id, row);
      }
    } catch {
      console.warn('Could not read shared alarm snoozes. Using local alarms.');
    } finally {
      clearTimeout(timer);
      batch.waiting--;
      if (!batch.waiting && pending === batch) reset();
    }
    return [...batch.hits.values()].filter(row => row.expiresAt > Date.now());
  }

  async function save (alarm, eventName, maximum) {
    try {
      const write = snoozeWrite(alarm, eventName, maximum);
      await bounded(() => ctx.alarmStorage.setSnooze(write), timeout);
      return true;
    } catch {
      console.warn('Could not confirm shared alarm snooze. Local snooze applied.');
      return null;
    }
  }

  return {refresh, save, reset};
}

module.exports = {create, eligible, key, snoozeWrite, MAX_SNOOZE_MS};
