'use strict';

const readContract = require('../../../storage/read-contract');

const apiConst = require('../../const.json')
  , security = require('../../security')
  , opTools = require('../../shared/operationTools')
  , renderer = require('../../shared/renderer')
  , input = require('./input')
  , regexFields = require('./regex-fields')
  , FieldsProjector = require('../../shared/fieldsProjector')
  , safeRegex = require('../../../server/safe-regex')
  , storageFailure = require('../../../api/shared/storage-failure')
  ;


/**
  * SEARCH: Search documents from the collection
  */
async function search (opCtx) {

  const { req, res, col } = opCtx;

  if (col.colName === 'settings') {
    await security.demandPermission(opCtx, `api:${col.colName}:admin`);
  } else {
    await security.demandPermission(opCtx, `api:${col.colName}:read`);
  }

  const fieldsProjector = new FieldsProjector(req.query.fields);

  const filter = input.parseFilter(req, res, opCtx.regexFields);
  if (filter === null) return;

  const sort = input.parseSort(req, res, col.defaultSort)
    , limit = col.parseLimit(req, res)
    , skip = input.parseSkip(req, res)
    , projection = fieldsProjector.storageProjection()
    , onlyValid = true
    ;


  if (sort !== null && limit !== null && skip !== null && projection !== null) {
    const result = await col.storage.findMany({ filter
      , sort
      , limit
      , skip
      , projection
      , onlyValid });

    if (!result)
      throw new Error('empty result');
    result.forEach((doc) => col.resolveDates(doc));
    readContract.setHeader(res, result, {enabled: opCtx.env.apiV3DataWarnings, partial: fieldsProjector.isPartial()});
    result.forEach((doc) => fieldsProjector.applyProjection(doc));

    res.status(apiConst.HTTP.OK);
    renderer.render(res, result);
  }
}


function searchOperation (ctx, env, app, col, resolveRequest) {

  // A shared multitenant route has no collection until a request selects one.
  const allowed = resolveRequest ? null : regexFields(col.colName, app.get('API3_REGEX_EXTRA_FIELDS'));

  return async function operation (req, res) {

    // Shared multitenant routes select concrete operation state once per request.
    // Ordinary callers retain their existing closed-over composition.
    const opCtx = resolveRequest ? resolveRequest(req, res) : { app, ctx, env, col, req, res };
    const operationCollection = opCtx.col;
    opCtx.regexFields = allowed || regexFields(operationCollection.colName, opCtx.app.get('API3_REGEX_EXTRA_FIELDS'));

    try {
      opCtx.auth = await security.authenticate(opCtx);

      await search(opCtx);

    } catch (err) {
      console.error(err);
      if (res.headersSent) return;
      // The same answers API v1 gives for a refused pattern and for a query
      // stopped at the regular-expression time limit.
      if (safeRegex.isQueryTimeoutError(err)) {
        return opTools.sendJSONStatus(res, apiConst.HTTP.SERVICE_UNAVAILABLE, apiConst.MSG.HTTP_503_QUERY_TIMEOUT);
      }
      if (safeRegex.isRegexBusyError(err)) {
        res.set('Retry-After', String(safeRegex.REGEX_BUSY_RETRY_AFTER_S));
        return opTools.sendJSONStatus(res, apiConst.HTTP.SERVICE_UNAVAILABLE, err.message);
      }
      if (safeRegex.isUnsafeRegexError(err)) {
        return opTools.sendJSONStatus(res, apiConst.HTTP.BAD_REQUEST, err.message);
      }
      if (storageFailure.answer(res, operationCollection, err)) return;
      return opTools.sendJSONStatus(res, apiConst.HTTP.INTERNAL_ERROR, apiConst.MSG.STORAGE_ERROR);
    }
  };
}

module.exports = searchOperation;
