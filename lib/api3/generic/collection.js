'use strict';

const apiConst = require('../const.json')
  , dateTools = require('../shared/dateTools')
  , opTools = require('../shared/operationTools')
  , stringTools = require('../shared/stringTools')
  , MongoCollectionStorage = require('../storage/mongoCollection')
  , CachedCollectionStorage = require('../storage/mongoCachedCollection')
  , searchOperation = require('./search/operation')
  , createOperation = require('./create/operation')
  , readOperation = require('./read/operation')
  , updateOperation = require('./update/operation')
  , patchOperation = require('./patch/operation')
  , deleteOperation = require('./delete/operation')
  , historyOperation = require('./history/operation')
  , collectionWriteIntent = require('../shared/collectionWriteIntent')
  , tenantScope = require('../../storage/tenant-scope')
  ;

/**
  * Generic collection (abstraction over each collection specifics)
  * @param {string} colName - name of the collection inside the storage system
  * @param {function} fallbackGetDate - function that tries to create srvModified virtually from other fields of document
  * @param {Array} dedupFallbackFields - fields that all need to be matched to identify document via fallback deduplication
  * @param {function} fallbackHistoryFilter - function that creates storage filter for all newer records (than the timestamp from first function parameter)
  */
function Collection ({ ctx, env, app, colName, storageColName, fallbackGetDate, dedupFallbackFields,
    fallbackDateField, defaultSort, storage, intentFactory, validateCreate, createError, validatePatch, storageError }) {
  const self = this;

  self.colName = colName;
  self.fallbackGetDate = fallbackGetDate;
  self.dedupFallbackFields = app.get('API3_DEDUP_FALLBACK_ENABLED') ? dedupFallbackFields : [];
  self.autoPruneDays = app.setENVTruthy('API3_AUTOPRUNE_' + colName.toUpperCase());
  self.nextAutoPrune = new Date();

  if (storage !== undefined) {
    if (!storage || typeof intentFactory !== 'function') throw new TypeError('Injected storage requires an intent factory');
    self.storage = storage;
    self.intentFactory = intentFactory;
    self.validateCreate = validateCreate;
    self.createError = createError;
    self.validatePatch = validatePatch;
    self.storageError = storageError;
  } else {
    const baseStorage = new MongoCollectionStorage(ctx, env, storageColName, colName);
    self.storage = new CachedCollectionStorage(ctx, env, colName, baseStorage);
  }

  self.fallbackDateField = fallbackDateField;
  // The order of a search that names no sort; absent, parseSort's own chain.
  self.defaultSort = defaultSort;

  self.mapRoutes = function mapRoutes () {
    const prefix = '/' + colName
      , prefixId = prefix + '/:identifier'
      , prefixHistory = prefix + '/history'
      ;


    // GET /{collection}
    app.get(prefix, searchOperation(ctx, env, app, self));

    // POST /{collection}
    app.post(prefix, createOperation(ctx, env, app, self));

    // GET /{collection}/history
    app.get(prefixHistory, historyOperation(ctx, env, app, self));

    // GET /{collection}/history
    app.get(prefixHistory + '/:lastModified', historyOperation(ctx, env, app, self));

    // GET /{collection}/{identifier}
    app.get(prefixId, readOperation(ctx, env, app, self));

    // PUT /{collection}/{identifier}
    app.put(prefixId, updateOperation(ctx, env, app, self));

    // PATCH /{collection}/{identifier}
    app.patch(prefixId, patchOperation(ctx, env, app, self));

    // DELETE /{collection}/{identifier}
    app.delete(prefixId, deleteOperation(ctx, env, app, self));
  };


  /**
    * Parse limit (max document count) from query string
    */
  self.parseLimit = function parseLimit (req, res) {
    const maxLimit = parseInt(app.get('API3_MAX_LIMIT'), 10) || apiConst.API3_MAX_LIMIT;
    let limit = maxLimit;

    if (req.query.limit) {
      // Read the digits the client actually wrote.  `isNaN` accepts `0x10` and
      // `1e2`, which `parseInt(_, 10)` then reads as `0` and `1`; and MongoDB
      // defines a limit of `0` as *no limit*, so `?limit=0x10` was answered
      // with the whole collection, ignoring API3_MAX_LIMIT entirely.
      const requested = /^\s*\d+\s*$/.test(req.query.limit)
        ? Number(req.query.limit)
        : NaN;

      if (Number.isSafeInteger(requested) && requested > 0 && requested <= maxLimit) {
        limit = requested;
      }
      else {
        opTools.sendJSONStatus(res, apiConst.HTTP.BAD_REQUEST, apiConst.MSG.HTTP_400_BAD_LIMIT);
        return null;
      }
    }

    return limit;
  };



  /**
    * Fetch modified date from document (with possible fallback and back-fill to srvModified/srvCreated)
    * @param {Object} doc - document loaded from database
    */
  self.resolveDates = function resolveDates (doc) {
    let modifiedDate;
    try {
      if (doc.srvModified) {
        modifiedDate = new Date(doc.srvModified);
      }
      else {
        if (typeof (self.fallbackGetDate) === 'function') {
          modifiedDate = self.fallbackGetDate(doc);
          if (modifiedDate) {
            doc.srvModified = modifiedDate.getTime();
          }
        }
      }

      if (doc.srvModified && !doc.srvCreated) {
        doc.srvCreated = modifiedDate.getTime();
      }
    }
    catch (error) {
      console.warn(error);
    }
    return modifiedDate instanceof Date && Number.isFinite(modifiedDate.getTime()) ? modifiedDate : undefined;
  };


  /**
   * Deletes old documents from the collection if enabled (for this collection)
   * in the background (asynchronously)
   * */
  self.autoPrune = function autoPrune () {

    if (!stringTools.isNumberInString(self.autoPruneDays))
      return;

    const autoPruneDays = parseFloat(self.autoPruneDays);
    if (autoPruneDays <= 0)
      return;

    if (new Date() > self.nextAutoPrune) {

      const deleteBefore = new Date(new Date().getTime() - (autoPruneDays * 24 * 3600 * 1000));

      const filter =  [
        { field: 'srvCreated', operator: 'lt', value: deleteBefore.getTime() },
        { field: 'created_at', operator: 'lt', value: deleteBefore.toISOString() },
        { field: 'date', operator: 'lt', value: deleteBefore.getTime() }
      ];

      // let's autoprune asynchronously (we won't wait for the result);
      // a failed prune is logged and retried at the next hourly slot. It goes
      // through the write step, which resolves the records it removes with
      // the delete's own OR and names them to the cache (write-contract Q-U).
      collectionWriteIntent({ col: self, ctx, env })
        .write({ op: 'prune', target: { filter } })
        .then(function deleteDone (written) {
          const result = written && written.adapter;
          if (result && result.deleted) {
            console.info('Auto-pruned ' + result.deleted + ' documents from ' + self.colName + ' collection ');
          }
        })
        .catch(function deleteFailed (err) {
          console.error('Auto-prune of ' + self.colName + ' collection failed:', err);
        });

      self.nextAutoPrune = new Date(new Date().getTime() + (3600 * 1000));
    }
  };


  /**
    * Parse date and utcOffset + optional created_at fallback
    * @param {Object} doc
    */
   self.parseDate = function parseDate (doc) {
    if (doc && typeof doc === 'object' && Object.keys(doc).length > 0) {

      let values = app.get('API3_CREATED_AT_FALLBACK_ENABLED')
        ? [doc.date, doc.created_at]
        : [doc.date];

      let m = dateTools.parseToMoment(values);
      if (m && m.isValid()) {
        // fractional-epoch-date: a number of milliseconds is kept as sent,
        // fraction included; seconds and date text become milliseconds.
        const sentMs = typeof doc.date === 'number' && Math.trunc(doc.date) === m.valueOf();
        doc.date = sentMs ? doc.date : m.valueOf();

        if (typeof doc.utcOffset === 'undefined') {
          const offset = m.utcOffset();
          doc.utcOffset = Object.is(offset, -0) ? 0 : offset;
        }

        // devicestatus-created-at-canonical (Q-S9a, coordinator 2026-11-28):
        // multitenant device status always stores the canonical created_at,
        // whatever API3_CREATED_AT_FALLBACK_ENABLED says.
        if (app.get('API3_CREATED_AT_FALLBACK_ENABLED') || (self.colName === 'devicestatus' && !tenantScope.singleSite())) {
          doc.created_at = m.toISOString();
        }
        else {
          if (doc.created_at)
            delete doc.created_at;
        }
      }
    }
  }
}

module.exports = Collection;
