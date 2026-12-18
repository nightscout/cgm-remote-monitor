'use strict';

const crypto = require('node:crypto');
const writeStep = require('../storage/write-step');

const MAX_WAIT = 250;
const RETAIN_MS = 60000;
const TIMEOUT_MS = 500;
const QUOTA_WINDOW_MS = 60000;
const QUOTA_ATTEMPTS = 300;

function init (env, ctx, failureDelay) {
  if (!ctx?.store?.collection || failureDelay <= 0) return null;

  const name = (env.authentication_collections_prefix || 'auth_') + 'failed_peers';
  const raw = ctx.store.collection(name);
  if (!raw || typeof raw.createIndex !== 'function') return null;
  const collection = writeStep.collection(raw, {
    name, source: 'internal', bus: ctx.bus
  });
  let index;

  // The site's API key is already shared by its replicas. Keep raw addresses
  // and attempted credentials out of MongoDB. Without an API key, this is a
  // one-way digest scoped by the site's collection prefix.
  function key (kind, value) {
    const input = kind + '\0' + String(value);
    const material = env.enclave?.isApiKeySet?.()
      ? env.enclave.getSubjectHash('failed-peer-key') : name;
    return crypto.createHmac('sha256', material).update(input).digest('hex');
  }

  async function ready () {
    if (!index) {
      index = collection.createIndex({expiresAt: 1}, {expireAfterSeconds: 0, timeoutMS: TIMEOUT_MS})
        .catch(function retryLater (error) { index = null; throw error; });
    }
    await index;
  }

  return {
    attempt: async function attempt (data) {
      await ready();
      const id = key('peer', data.peer);
      const now = Date.now();
      const filter = {_id: id, expiresAt: {$gt: new Date(now)}};
      const row = await collection.findOne(filter, {
        projection: {waitUntil: 1, quotaStart: 1}, readPreference: 'primary', timeoutMS: TIMEOUT_MS
      });
      const active = row && (row.waitUntil > now || row.quotaStart > now - QUOTA_WINDOW_MS);
      let limited = false;
      if (active && !data.signedSession) {
        const stillActive = {$or: [{waitUntil: {$gt: now}}, {quotaStart: {$gt: now - QUOTA_WINDOW_MS}}]};
        const currentWindow = {$gt: ['$quotaStart', now - QUOTA_WINDOW_MS]};
        const changed = await collection.updateOne({...filter, ...stillActive}, [{$set: {
          quotaStart: {$cond: [currentWindow, '$quotaStart', now]}
          , quotaUsed: {$cond: [currentWindow, {$add: [{$ifNull: ['$quotaUsed', 0]}, 1]}, 1]}
        }}], {timeoutMS: TIMEOUT_MS});
        if (changed.matchedCount) {
          const current = await collection.findOne(filter, {
            projection: {quotaUsed: 1}, readPreference: 'primary', timeoutMS: TIMEOUT_MS
          });
          limited = current?.quotaUsed > QUOTA_ATTEMPTS;
        }
      }
      return {
        id, address: key('address', data.ip), credential: key('credential', data.api_secret || data.token)
        , waitUntil: row?.waitUntil || 0, limited
      };
    }
    , failure: async function failure (attempt) {
      const now = Date.now();
      const active = {$and: [{$gt: ['$until', now]}, {$ne: ['$address', attempt.address]}
        , {$ne: ['$credential', attempt.credential]}]};
      const filter = {_id: attempt.id};
      const update = [{$set: {
        address: attempt.address, credential: attempt.credential
        , waitUntil: {$cond: [{$or: [{$gt: ['$waitUntil', now]}, active]}, now + Math.min(failureDelay, MAX_WAIT), 0]}
        , until: now + failureDelay
        , expiresAt: new Date(now + failureDelay + RETAIN_MS)
      }}];
      try {
        await collection.updateOne(filter, update, {upsert: true, timeoutMS: TIMEOUT_MS});
      } catch (error) {
        // Two replicas can both observe an absent _id before their upserts.
        // The unique _id index chooses one; apply the second failure to it.
        if (error.code !== 11000) throw error;
        await collection.updateOne(filter, update, {timeoutMS: TIMEOUT_MS});
      }
    }
  };
}

module.exports = init;
