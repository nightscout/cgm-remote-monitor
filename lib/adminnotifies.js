'use strict';

// The admin-notice store is bounded. Notices are kept in a Map keyed by
// `aggregateKey` when the emitter gives one, else by the message text, so a
// repeat is found in constant time and counted. Callers that embed a
// caller-chosen value in the message (a failed sign-in names the apparent
// client address) pass an `aggregateKey` and a `sample`: one notice per kind,
// with a count and the most recent distinct samples, capped.
const MAX_NOTIFIES = 200;
const MAX_SAMPLES = 10;

function init (ctx) {

  const adminnotifies = {};
  // Map iteration order is insertion order; a touched entry is re-inserted,
  // so the first non-persistent entry is the least recently recorded one.
  let store = new Map();

  adminnotifies.MAX_NOTIFIES = MAX_NOTIFIES;
  adminnotifies.MAX_SAMPLES = MAX_SAMPLES;

  function evictOldest () {
    for (const [key, obj] of store) {
      if (!obj.persistent) {
        store.delete(key);
        return true;
      }
    }
    return false;
  }

  adminnotifies.addNotify = function addnotify (notify) {
    if (!ctx.settings.adminNotifiesEnabled) {
      console.log('Admin notifies disabled, skipping notify', notify);
      return;
    }

    if (!notify) return;

    notify.title = notify.title || 'No title';
    notify.message = notify.message || 'No message';
    const sample = notify.sample;
    const key = notify.aggregateKey !== undefined ? 'k:' + String(notify.aggregateKey) : 'm:' + notify.message;
    delete notify.sample;
    delete notify.aggregateKey;

    const existing = store.get(key);
    const now = Date.now();

    if (existing) {
      existing.count += 1;
      existing.lastRecorded = now;
      if (sample !== undefined) {
        // The message names the latest sample; the list keeps recent distinct ones.
        existing.message = notify.message;
        existing.samples = existing.samples || [];
        const at = existing.samples.indexOf(sample);
        if (at !== -1) existing.samples.splice(at, 1);
        existing.samples.push(sample);
        if (existing.samples.length > MAX_SAMPLES) existing.samples.shift();
      }
      store.delete(key);
      store.set(key, existing);
      return;
    }

    notify.count = 1;
    notify.lastRecorded = now;
    if (sample !== undefined) notify.samples = [sample];
    if (store.size >= MAX_NOTIFIES && !evictOldest()) return;
    store.set(key, notify);
  }

  adminnotifies.getNotifies = function getNotifies () {
    return Array.from(store.values());
  }

  Object.defineProperty(adminnotifies, 'notifies', { get: adminnotifies.getNotifies, enumerable: true });

  ctx.bus.on('admin-notify', adminnotifies.addNotify);
  adminnotifies.clean = function cleanNotifies () {
    const now = Date.now();
    for (const [key, obj] of store) {
      if (!(obj.persistent || (now - obj.lastRecorded) < 1000 * 60 * 60 * 12)) store.delete(key);
    }
  }

  adminnotifies.cleanAll = function cleanAll() {
    store = new Map();
  }

  adminnotifies.cleanAll();

  ctx.bus.on('tick', adminnotifies.clean);

  return adminnotifies;
}

module.exports = init;
