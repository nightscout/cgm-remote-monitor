'use strict';

const writeStep = require('./write-step');

const DEFAULT_ALARM_COLLECTION = 'alarmsnooze';

const {key} = require('../shared-snoozes');

function init (ctx, env) {
  // Sites that share one database must not share snooze state, so the name
  // follows the other MONGO_*_COLLECTION settings.
  const collectionName = (env && env.alarmsnooze_collection) || DEFAULT_ALARM_COLLECTION;

  function getCollection () {
    if (!ctx || !ctx.store || typeof ctx.store.collection !== 'function') return null;
    // Writes cross the same boundary as the other storage adapters.
    return writeStep.collection(ctx.store.collection(collectionName), {name: 'alarmsnooze',
      source: 'v1/internal', bus: ctx.bus, env: env});
  }

  return {
    // One indexed query for the whole evaluation, including urgent snoozes
    // that cover a warning. Ignore expired records even before TTL cleanup.
    getSnoozes: async function getSnoozes (keys) {
      const coll = getCollection();
      if (!coll) throw new Error('Storage unavailable');
      return coll.find({
        _id: {$in: keys}, expiresAt: {$gt: new Date()}, snoozeVersion: 1
      }, {readPreference: 'primary', timeoutMS: env.alarm_refresh_timeout_ms}).toArray();
    },
    setSnooze: async function setSnooze (level, group, lastAckTime, silenceTime, direction) {
      const coll = getCollection();
      if (!coll) throw new Error('Storage unavailable');
      const normalizedGroup = group || 'default';
      const newExpiresAt = new Date(lastAckTime + silenceTime);
      // Aggregation-pipeline $set with $cond: only overwrite when new expiresAt
      // is later than the existing one (or when no doc exists yet, via $ifNull).
      // This prevents a shorter snooze from clobbering a longer one across instances.
      const winner = { $gt: [newExpiresAt, { $ifNull: ['$expiresAt', new Date(0)] }] };
      const result = await coll.updateOne(
        { _id: key(level, normalizedGroup, direction) },
        [{
          $set: {
            snoozeVersion: 1, level: level, direction: direction || null,
            // $literal keeps a group such as "$field" from being read as an expression.
            group: { $literal: normalizedGroup },
            lastAckTime: { $cond: [winner, lastAckTime, '$lastAckTime'] },
            silenceTime: { $cond: [winner, silenceTime, '$silenceTime'] },
            expiresAt:   { $cond: [winner, newExpiresAt, '$expiresAt'] }
          }
        }],
        { upsert: true, timeoutMS: env.alarm_refresh_timeout_ms }
      );
      if (!result.acknowledged) throw new Error('Snooze write not acknowledged');
    },
    ensureIndexes: async function ensureIndexes () {
      const coll = getCollection();
      if (!coll) return null;
      return coll.createIndex({ expiresAt: 1 }, {
        expireAfterSeconds: 0, partialFilterExpression: { snoozeVersion: 1 }
      });
    }
  };
}

// Sites that share a database give each collection its own name. If any of those
// names was changed but the snooze collection kept its default, another site on
// the same database would share this site's snoozes.
init.hasSharedNameHazard = function hasSharedNameHazard (env) {
  const name = env.alarmsnooze_collection;
  const prefix = env.authentication_collections_prefix || 'auth_';
  if (!name || name === 'nightscout_history_repairs' || name.startsWith(prefix)) return true;
  if (name === DEFAULT_ALARM_COLLECTION && prefix !== 'auth_') return true;
  return ['entries', 'treatments', 'profile', 'devicestatus', 'settings', 'food', 'activity']
    .some(function unsafe (collection) {
      const actual = env[collection + '_collection'] || collection;
      return actual === name || (name === DEFAULT_ALARM_COLLECTION && actual !== collection);
    });
};

module.exports = init;
