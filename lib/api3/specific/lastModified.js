'use strict';

function configure (app, ctx, env) {
  const express = require('express')
    , api = express.Router( )
    , apiConst = require('../const.json')
    , security = require('../security')
    , opTools = require('../shared/operationTools')
    , storageFailure = require('../../api/shared/storage-failure')
  ;

  api.get('/lastModified', async function getLastModified (req, res) {

    // The collection whose read failed first: its storageError hook answers
    // the failure, as in the generic v3 operations.
    let failed = null;

    async function getLastModified (col) {

      let result;
      async function last (field) {
        if (typeof col.storage.getLastModified === 'function') return col.storage.getLastModified(field);
        const [doc] = await col.storage.findFiltered(null, {
          sort: { [field]: -1 }, limit: 1, projection: { [field]: 1 }, options: { normalize: false }
        });
        return doc;
      }
      const lastModified = await last('srvModified');

      if (lastModified) {
        result = lastModified.srvModified ? lastModified.srvModified : null;
      }

      if (col.fallbackDateField) {

        const lastModified = await last(col.fallbackDateField);

        if (lastModified && lastModified[col.fallbackDateField]) {
          let timestamp = lastModified[col.fallbackDateField];
          if (typeof(timestamp) === 'string') {
            timestamp = (new Date(timestamp)).getTime();
          }

          if (result === null || result < timestamp) {
            result = timestamp;
          }
        }
      }

      return { colName: col.colName, lastModified: result };
    }


    async function collectionsAsync (auth) {

      const cols = app.get('collections')
        , promises = []
        , output = {}
        ;

      for (const colName in cols) {
        const col = cols[colName];

        if (security.checkPermission(auth, 'api:' + col.colName + ':read')) {
          promises.push(getLastModified(col).catch(err => {
            if (!failed) failed = col;
            throw err;
          }));
        }
      }

      const results = await Promise.all(promises);

      for (const result of results) {
        if (result.lastModified)
          output[result.colName] = result.lastModified;
      }

      return output;
    }


    async function operation (opCtx) {

      const { res, auth } = opCtx;
      const srvDate = new Date();

      let info = {
        srvDate: srvDate.getTime(),
        collections: { }
      };

      info.collections = await collectionsAsync(auth);

      opTools.sendJSON({ res, result: info });
    }


    const opCtx = { app, ctx, env, req, res };

    try {
      opCtx.auth = await security.authenticate(opCtx);

      await operation(opCtx);

    } catch (err) {
      console.error(err);
      if (!res.headersSent) {
        if (failed && storageFailure.answer(res, failed, err)) return;
        return opTools.sendJSONStatus(res, apiConst.HTTP.INTERNAL_ERROR, apiConst.MSG.STORAGE_ERROR);
      }
    }
  });

  return api;
}
module.exports = configure;
