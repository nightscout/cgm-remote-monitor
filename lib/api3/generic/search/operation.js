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

  const sort = input.parseSort(req, res)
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


function searchOperation (ctx, env, app, col) {

  const allowed = regexFields(col.colName, app.get('API3_REGEX_EXTRA_FIELDS'));

  return async function operation (req, res) {

    const opCtx = { app, ctx, env, col, req, res, regexFields: allowed };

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
      if (safeRegex.isUnsafeRegexError(err)) {
        return opTools.sendJSONStatus(res, apiConst.HTTP.BAD_REQUEST, err.message);
      }
      return opTools.sendJSONStatus(res, apiConst.HTTP.INTERNAL_ERROR, apiConst.MSG.STORAGE_ERROR);
    }
  };
}

module.exports = searchOperation;
