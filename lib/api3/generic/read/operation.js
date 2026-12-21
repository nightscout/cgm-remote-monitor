'use strict';

const readContract = require('../../../storage/read-contract');

const apiConst = require('../../const.json')
  , security = require('../../security')
  , opTools = require('../../shared/operationTools')
  , dateTools = require('../../shared/dateTools')
  , renderer = require('../../shared/renderer')
  , FieldsProjector = require('../../shared/fieldsProjector')
  , storageFailure = require('../../../api/shared/storage-failure')
  ;

/**
  * READ: Retrieves a single document from the collection
  */
async function read (opCtx) {

  const { app, req, res, col } = opCtx;

  const permission = security.readByIdPermission(app, col);
  // AAPSClient treats a missing settings document as optional and a 403 as a
  // failed sync step. Hide it from ordinary readers before looking it up.
  if (permission === 'api:settings:admin' && !security.checkPermission(opCtx.auth, permission)
      && security.checkPermission(opCtx.auth, 'api:settings:read')) {
    return opTools.sendJSON({ res, status: apiConst.HTTP.NOT_FOUND });
  }
  await security.demandPermission(opCtx, permission);

  const fieldsProjector = new FieldsProjector(req.query.fields);

  const result = await col.storage.findOne(req.params.identifier
    , fieldsProjector.storageProjection());

  if (!result)
    throw new Error('empty result');

  if (result.length === 0) {
    return opTools.sendJSON({ res, status: apiConst.HTTP.NOT_FOUND });
  }

  const doc = result[0];
  if (doc.isValid === false) {
    return opTools.sendJSON({ res, status: apiConst.HTTP.GONE });
  }


  const modifiedDate = col.resolveDates(doc);
  if (modifiedDate) {
    res.setHeader('Last-Modified', modifiedDate.toUTCString());

    const ifModifiedSince = req.get('If-Modified-Since');

    if (ifModifiedSince
      && dateTools.floorSeconds(modifiedDate) <= dateTools.floorSeconds(new Date(ifModifiedSince))) {
      return res.status(apiConst.HTTP.NOT_MODIFIED).end();
    }
  }

  readContract.setHeader(res, doc, {enabled: opCtx.env.apiV3DataWarnings, partial: fieldsProjector.isPartial()});
  fieldsProjector.applyProjection(doc);

  res.status(apiConst.HTTP.OK);
  renderer.render(res, doc);
}


function readOperation (ctx, env, app, col, resolveRequest) {

  return async function operation (req, res) {

    // Shared multitenant routes select concrete operation state once per request.
    // Ordinary callers retain their existing closed-over composition.
    const opCtx = resolveRequest ? resolveRequest(req, res) : { app, ctx, env, col, req, res };
    const operationCollection = opCtx.col;

    try {
      opCtx.auth = await security.authenticate(opCtx);

      await read(opCtx);

    } catch (err) {
      console.error(err);
      if (!res.headersSent) {
        if (storageFailure.answer(res, operationCollection, err)) return;
        return opTools.sendJSONStatus(res, apiConst.HTTP.INTERNAL_ERROR, apiConst.MSG.STORAGE_ERROR);
      }
    }
  };
}

module.exports = readOperation;
