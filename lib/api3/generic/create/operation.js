'use strict';

const apiConst = require('../../const.json')
  , security = require('../../security')
  , insert = require('./insert')
  , replace = require('../update/replace')
  , validate = require('./validate')
  , opTools = require('../../shared/operationTools')
  , writePurifier = require('../../shared/writePurifier')
  , acknowledge = require('./acknowledge')
  , writeIntent = require('../../../storage/write-intent')
  , logPrivacy = require('../../../server/log-privacy')
  , { mealComponents } = require('../../../server/treatment-fallback-key')
  ;


/**
 * CREATE: Inserts a new document into the collection
 */
async function create (opCtx) {

  const { col, req, res } = opCtx;
  const doc = req.body;

  if (!doc || (typeof doc === 'object' && Object.keys(doc).length === 0)) {
    return opTools.sendJSONStatus(res, apiConst.HTTP.BAD_REQUEST, apiConst.MSG.HTTP_400_BAD_REQUEST_BODY);
  }

  // POST may resolve to either an insert or a deduplicating replacement.
  // Reject callers that cannot perform either operation before processing
  // the request; the selected branch demands the
  // exact create/update permission below.
  const canCreate = security.checkPermission(opCtx.auth, `api:${col.colName}:create`)
    , canUpdate = security.checkPermission(opCtx.auth, `api:${col.colName}:update`);
  if (!canCreate && !canUpdate) {
    await security.demandPermission(opCtx, `api:${col.colName}:create`);
  }

  if (opTools.refuseClientId(doc, res))
    return;

  if (opTools.refuseClinicalFields(opCtx, doc)) return;

  writePurifier.purifyWritableDocument(opCtx, doc);
  col.parseDate(doc);

  // identifier-format (ID-Q6), after the _id step (refuseClientId): an invalid
  // identifier is treated as absent, so one is computed below; under
  // WRITE_IDENTIFIER=strict the document is refused as an invalid identifier.
  const step = writeIntent.forCollectionIntent(col.storage, col.colName, 'v3', { env: opCtx.env, bus: opCtx.ctx && opCtx.ctx.bus });
  if (step.identifiers([doc]).length > 0) {
    return opTools.sendJSONStatus(res, apiConst.HTTP.BAD_REQUEST, apiConst.MSG.HTTP_400_BAD_FIELD_IDENTIFIER);
  }
  // Whether API v3 computes the identifier (none was sent, or an invalid one
  // was treated as absent): the write step's on-deleted tells the two apart.
  const computedIdentifier = !doc.identifier;
  opTools.resolveIdentifier(doc, col.colName);

  // Validate identifier/dedup fields before using them in a MongoDB selector.
  if (validate(opCtx, doc) !== true)
    return;

  // The identifying read is the write step's (lib/storage/write-intent.js,
  // identifier-match): the record the identifier names, or a record with no
  // identifier matching the fallback fields; null when there is none.
  const storageDoc = await step
    .match({ op: 'create', docs: [doc], fallbackFields: col.dedupFallbackFields, computedIdentifier });

  if (storageDoc) {
    // A re-send whose identifier names a deleted record (on-deleted, ID-Q4),
    // and one the collection's rule acknowledges, are acknowledged: nothing is
    // written and a deleted record stays deleted. Any other re-send is the
    // deduplicating write, which the write step merges into the stored record
    // (merge on match, ID-Q8; device status by its identifier too, ID-Q2).
    // WRITE_RESEND (ID-RESEND-SWITCH) decides a live match: acknowledged or
    // refused (409) without a write, or the deduplicating write. Each answer
    // without a write is settled with the write step, so it has its
    // WriteResult (and D-EVENT) as a write does.
    const intent = { op: 'create', docs: [doc], computedIdentifier };
    const deletedAction = step.onDeleted(intent, storageDoc);
    const action = deletedAction === 'acknowledged' ? 'acknowledged' : step.resendAction(intent, storageDoc);
    if (action === 'ambiguous-meal') {
      // No safe target exists. Do not validate against or return an arbitrary
      // row. As for any deduplicating POST, require update permission first.
      await security.demandPermission(opCtx, `api:${col.colName}:update`);
      const message = 'Ambiguous meal upload. Nothing was saved. Check the original records and supply the correct identifier.';
      const when = new Date(doc.date);
      console.warn(logPrivacy.recordForLog(doc, {
        op: 'Ambiguous meal upload refused', collection: col.colName,
        ref: Number.isFinite(when.getTime()) ? when.toISOString() : 'invalid date',
        debug: logPrivacy.debugLogging(opCtx.env), untrusted: true,
        payload: { components: mealComponents(doc) }
      }));
      opCtx.ctx.bus.emit('admin-notify', {
        title: 'Meal upload needs review'
        , message: 'A meal upload was not saved. Look for “Ambiguous meal upload” in the server logs for the treatment time in UTC. Compare the uploader history with Nightscout before correcting the records.'
        , persistent: true
      });
      step.settle(intent, null, 'refused', 'ambiguous-meal');
      return opTools.sendJSONStatus(res, apiConst.HTTP.BAD_REQUEST, message);
    } else if (action === 'acknowledged') {
      if (await acknowledge(opCtx, doc, storageDoc)) {
        step.settle(intent, storageDoc, 'unchanged'
          , deletedAction === 'acknowledged' ? writeIntent.DELETED_REASON : writeIntent.RESEND_REASON);
      }
    } else if (action === 'refused') {
      if (await acknowledge.refuse(opCtx, doc, storageDoc)) {
        step.settle(intent, storageDoc, 'refused', writeIntent.RESEND_REASON);
      }
    } else {
      await replace(opCtx, doc, storageDoc, { isDeduplication: true });
    }
  }
  else {
    // The write step's retry after a lost race applies on-deleted as above.
    opCtx.computedIdentifier = computedIdentifier;
    await insert(opCtx, doc);
  }
}


function createOperation (ctx, env, app, col) {

  return async function operation (req, res) {

    const opCtx = { app, ctx, env, col, req, res };

    try {
      opCtx.auth = await security.authenticate(opCtx);

      await create(opCtx);

    } catch (err) {
      console.error(err);
      if (!res.headersSent) {
        return opTools.sendJSONStatus(res, apiConst.HTTP.INTERNAL_ERROR, apiConst.MSG.STORAGE_ERROR);
      }
    }
  };
}

module.exports = createOperation;
