'use strict';

const dateTools = require('../../shared/dateTools')
  , apiConst = require('../../const.json')
  , security = require('../../security')
  , insert = require('../create/insert')
  , replace = require('./replace')
  , opTools = require('../../shared/operationTools')
  , writePurifier = require('../../shared/writePurifier')
  , collectionWriteIntent = require('../../shared/collectionWriteIntent')
  ;

/**
  * UPDATE: Updates a document in the collection
  */
async function update (opCtx) {

  const { col, req, res } = opCtx;  const doc = req.body;

  if (!doc || (typeof doc === 'object' && Object.keys(doc).length === 0)) {
    return opTools.sendJSONStatus(res, apiConst.HTTP.BAD_REQUEST, apiConst.MSG.HTTP_400_BAD_REQUEST_BODY);
  }

  // PUT may resolve to either an insert or a replacement. Require at least
  // one applicable write permission before processing or querying the body;
  // the selected branch demands its exact permission below.
  const canCreate = security.checkPermission(opCtx.auth, `api:${col.colName}:create`)
    , canUpdate = security.checkPermission(opCtx.auth, `api:${col.colName}:update`);
  if (!canCreate && !canUpdate) {
    await security.demandPermission(opCtx, `api:${col.colName}:update`);
  }

  if (opTools.refuseClientId(doc, res))
    return;

  if (opTools.refuseClinicalFields(opCtx, doc)) return;

  writePurifier.purifyWritableDocument(opCtx, doc);
  col.parseDate(doc);
  opTools.resolveIdentifier(doc);

  // The identifying read is the write step's (lib/storage/write-intent.js,
  // identifier-match): the record the route's identifier names, or null. Of
  // several records that store the identifier, the one P4 picks by the
  // body's time key (ID-Q5), which the replace then writes.
  const identifier = req.params.identifier;
  const storageDoc = await collectionWriteIntent(opCtx)
    .match({ op: 'update', docs: [doc], target: { identifier } });

  doc.identifier = identifier;
  // Route parameters are outside req.body, so purify the final document again
  // after copying the route-derived identifier into the persisted shape.
  writePurifier.purifyWritableDocument(opCtx, doc);

  if (typeof col.validateCreate === 'function') col.validateCreate(doc);

  if (storageDoc) {
    await updateConditional(opCtx, doc, storageDoc);
  }
  else {
    await insert(opCtx, doc);
  }
}


async function updateConditional (opCtx, doc, storageDoc) {

  const { col, req, res } = opCtx;

  if (storageDoc.isValid === false) {
    return opTools.sendJSONStatus(res, apiConst.HTTP.GONE);
  }

  const modifiedDate = col.resolveDates(storageDoc)
    , ifUnmodifiedSince = req.get('If-Unmodified-Since');

  if (ifUnmodifiedSince
    && dateTools.floorSeconds(modifiedDate) > dateTools.floorSeconds(new Date(ifUnmodifiedSince))) {
    return opTools.sendJSONStatus(res, apiConst.HTTP.PRECONDITION_FAILED);
  }

  await replace(opCtx, doc, storageDoc);
}


function updateOperation (ctx, env, app, col, resolveRequest) {

  return async function operation (req, res) {

    // Shared multitenant routes select concrete operation state once per request.
    // Ordinary callers retain their existing closed-over composition.
    const opCtx = resolveRequest ? resolveRequest(req, res) : { app, ctx, env, col, req, res };
    const operationCollection = opCtx.col;

    try {
      opCtx.auth = await security.authenticate(opCtx);

      await update(opCtx);

    } catch (err) {
      if (opTools.sendKeyConflict(err, res)) return;
      console.error(err);
      if (!res.headersSent) {
        if (typeof operationCollection.storageError === 'function' && operationCollection.storageError(err, res) === true) return;
        return opTools.sendJSONStatus(res, apiConst.HTTP.INTERNAL_ERROR, apiConst.MSG.STORAGE_ERROR);
      }
    }
  };
}

module.exports = updateOperation;
