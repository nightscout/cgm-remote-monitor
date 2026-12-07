'use strict';

// The storage ports: the one interface the shared handlers and storage
// modules reach a backend through. One port set per process, chosen by the
// entrypoint before any route mounts and handed out as ctx.storagePorts:
//
//   single site (lib/server/bootevent.js, with ctx.store): mongo({ ctx, env })
//   multitenant (lib/server/serve/preview-domains.js):     the PostgreSQL set
//
//   storagePorts.resolve({ logical, source, validated }) -> Port
//       throws a TypeError for a pair the backend does not offer
//   storagePorts.rules
//       the backend's rules: the rule engine's write rules (write-intent.js
//       mongoRules, postgres-write-rules.js) and what the v1 modules and
//       routes do with a failed write
//
//   Port = {
//     storage                 the read/write interface over the collection
//     intentFactory(options)  its write step (lib/storage/write-intent.js);
//                             the step's planBatch(docs, intentOf) plans a v1
//                             array as the backend writes it
//     validate(doc, op)       op 'create' | 'patch': throws for a document the
//                             backend cannot store
//     classify(err, { read }) null, or the refusal the backend recognises in
//                             a failure, as data: { status, body, retryAfter,
//                             code, phase }. Pure; lib/api/shared/
//                             storage-failure.js writes it
//   }
//
// This module is the MongoDB set. MongoDB stores any document and classifies
// no failure: validate does nothing and classify answers null, so a handler's
// own reply text is what a single site sends.

const MongoCollection = require('../api3/storage/mongoCollection');
const CachedCollectionStorage = require('../api3/storage/mongoCachedCollection');
const writeIntent = require('./write-intent');

function validate ( ) { }
function classify ( ) { return null; }

// MongoDB's rules: the write rules of the rule engine, and what the v1
// modules and routes do with a failed write on this backend.
const RULES = Object.freeze(Object.assign({ }, writeIntent.mongoRules, {
  // Open decision (X-2 A.8-1): the activity DELETE answers 200 when MongoDB failed the delete.
  activityDeleteFailureIsAnswered: false
  // Open decision (X-2 A.8-2): a treatment or profile write that MongoDB failed is still announced
  // (data-received, and the unsaved treatment as data-update).
  , failedWriteIsAnnounced: true
  // A treatments or device-status DELETE that failed is passed on (next(err)).
  , deleteFailureIsStorageError: false
  // A failed device-status write is answered with the failure's message, as
  // API v1 always has.
  , statusWriteFailure: function statusWriteFailure (err) {
    if (err instanceof writeIntent.WriteRuleError) {
      console.log('Error reading device status ids', err.cause.message);
      return err.cause.message || err.cause;
    }
    console.log('Error inserting device status objects', err.message);
    return err.message || err;
  }
}));

// A v1 array is planned whole, once, before the first await, and written as
// one write.
function wholeBatch (step) {
  return Object.assign({ }, step, {
    planBatch: function planBatch (docs, intentOf) {
      const planned = step.plan(intentOf(docs));
      return { docs: planned.docs, write: function write ( ) { return step.write(planned); } };
    }
  });
}

/**
 * The MongoDB port set over ctx.store.
 * @param {Object} ctx the server context; ctx.store and ctx.bus are read when
 *   a port's storage or step is first used, never here, so a store swapped
 *   under a running server (tests do this) is the one read
 * @param {Object} env the server's
 */
function mongo ({ ctx, env }) {
  /**
   * @param {Object} request { logical, source, validated }, and what the v1
   *   modules know of their own collection: `physical`, its name in MongoDB
   *   (env's `<logical>_collection` when absent), and `env`, the one its
   *   storage is built with (profile's is built without one).
   */
  function resolve (request) {
    const logical = request.logical;
    const source = request.source;
    if (typeof logical !== 'string' || !logical || !Object.values(MongoCollection.SOURCES).includes(source)) {
      throw new TypeError('MongoDB storage offers no port for ' + logical + ':' + source);
    }
    const storageEnv = Object.prototype.hasOwnProperty.call(request, 'env') ? request.env : env;
    const physical = request.physical !== undefined ? request.physical : ((env && env[logical + '_collection']) || logical);
    let storage;
    function acquire ( ) {
      if (storage) return storage;
      if (source === MongoCollection.SOURCES.V3) {
        // API v3 reads through its cache over the collection, with v3's indexes.
        storage = new CachedCollectionStorage(ctx, storageEnv, logical, new MongoCollection(ctx, storageEnv, physical, logical));
      } else {
        // The index set is [] because bootevent owns v1's index pass.
        storage = new MongoCollection(ctx, storageEnv, physical, logical, [ ]
          , request.validated ? { source: source, validated: true } : { source: source });
      }
      return storage;
    }
    return {
      get storage ( ) { return acquire(); }
      /**
       * @param {Object} [options] { storage, env, bus }: `storage`, the
       *   interface (or a function returning it) the caller already holds, so
       *   the step writes through it; `env` and `bus` as the caller has them
       */
      , intentFactory: function intentFactory (options) {
        const given = options || { };
        return wholeBatch(writeIntent.forCollectionIntent(given.storage || acquire, logical, source, {
          env: Object.prototype.hasOwnProperty.call(given, 'env') ? given.env : env
          , bus: Object.prototype.hasOwnProperty.call(given, 'bus') ? given.bus : ctx && ctx.bus
          , rules: RULES
        }));
      }
      , validate: validate
      , classify: classify
    };
  }

  return Object.freeze({ resolve: resolve, rules: RULES });
}

module.exports = { mongo, wholeBatch };
