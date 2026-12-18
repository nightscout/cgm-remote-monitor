'use strict';

const readContract = require('../../../storage/read-contract');

const dateTools = require('../../shared/dateTools')
  , renderer = require('../../shared/renderer')
  , apiConst = require('../../const.json')
  , security = require('../../security')
  , opTools = require('../../shared/operationTools')
  , FieldsProjector = require('../../shared/fieldsProjector')
  , storageFailure = require('../../../api/shared/storage-failure')
  ;

/**
 * HISTORY: Retrieves incremental changes since timestamp
 */
async function history (opCtx, fieldsProjector) {

  const { req, res, col } = opCtx;

  let filter = parseFilter(opCtx)
    , limit = col.parseLimit(req, res)
    , projection = fieldsProjector.storageProjection()
    , sort = prepareSort()
    , skip = 0
    , onlyValid = false
    , logicalOperator = 'or'
    ;

  if (filter !== null && limit !== null && projection !== null) {

    // The URL cursor excludes the whole last millisecond on the next
    // request. Look ahead one row to avoid advancing past part of a tie.
    const exclusive = !!req.params.lastModified;
    const result = await col.storage.findMany({ filter
      , sort
      , limit: exclusive ? limit + 1 : limit
      , skip
      , projection
      , onlyValid
      , logicalOperator });

    if (!result)
      throw new Error('empty result');

    if (exclusive && result.length > limit) {
      const next = result.pop();
      let end = result.length;
      while (end > 0 && result[end - 1].srvModified === next.srvModified) end--;
      if (end > 0) {
        result.length = end;
      } else {
        // Even the first group exceeds the page. A timestamp alone cannot
        // split it. Preserve the hard limit and the existing 200 response.
        res.setHeader('Nightscout-History-Incomplete', 'true');
        // Smaller custom pages can split ordinary ties. Only alert on
        // evidence of a group too large for AAPSClient's 500-row page.
        if (col.colName === 'treatments' && limit >= 500) {
          opCtx.ctx.bus.emit('admin-notify', {
            title: 'Incomplete treatment history',
            message: 'A history page could not include all treatments sharing a sync time. AAPSClient may have missed records. Run the read-only check with node scripts/treatment-history.js and see the v16 upgrade guide.',
            persistent: true
          });
        }
      }
    }

    if (result.length === 0) {
      res.status(apiConst.HTTP.OK);
      return renderer.render(res, result);
    }

    const maxSrvModified = readContract.historyWatermark(result);
    if (maxSrvModified !== undefined) {
      res.setHeader('Last-Modified', (new Date(maxSrvModified)).toUTCString());
      res.setHeader('ETag', 'W/"' + maxSrvModified + '"');
    }

    readContract.setHeader(res, result, {enabled: opCtx.env.apiV3DataWarnings, partial: fieldsProjector.isPartial()});
    result?.forEach(fieldsProjector.applyProjection);

    res.status(apiConst.HTTP.OK);
    renderer.render(res, result);
  }
}


/**
 * Parse history filtering criteria from Last-Modified header
 */
function parseFilter (opCtx) {

  const { req, res } = opCtx;

  let lastModified
    , lastModifiedParam = req.params.lastModified
    , operator;

  if (lastModifiedParam) {

    // using param in URL as a source of timestamp
    const m = dateTools.parseToMoment(lastModifiedParam);

    if (m === null || !m.isValid()) {
      opTools.sendJSONStatus(res, apiConst.HTTP.BAD_REQUEST, apiConst.MSG.HTTP_400_BAD_LAST_MODIFIED);
      return null;
    }

    lastModified = m.toDate();
    operator = 'gt';
  }
  else {
    // using request HTTP header as a source of timestamp
    const lastModifiedHeader = req.get('Last-Modified');
    if (!lastModifiedHeader) {
      opTools.sendJSONStatus(res, apiConst.HTTP.BAD_REQUEST, apiConst.MSG.HTTP_400_BAD_LAST_MODIFIED);
      return null;
    }

    try {
      lastModified = dateTools.floorSeconds(new Date(lastModifiedHeader));
    } catch {
      opTools.sendJSONStatus(res, apiConst.HTTP.BAD_REQUEST, apiConst.MSG.HTTP_400_BAD_LAST_MODIFIED);
      return null;
    }
    operator = 'gte';
  }

  return [
    { field: 'srvModified', operator: operator, value: lastModified.getTime() }
  ];
}



/**
 * Prepare sorting for storage query
 */
function prepareSort () {
  return {
    srvModified: 1
  };
}


function historyOperation (ctx, env, app, col, resolveRequest) {

  return async function operation (req, res) {

    // Shared multitenant routes select concrete operation state once per request.
    // Ordinary callers retain their existing closed-over composition.
    const opCtx = resolveRequest ? resolveRequest(req, res) : { app, ctx, env, col, req, res };
    const operationCollection = opCtx.col;

    try {
      opCtx.auth = await security.authenticate(opCtx);

      if (operationCollection.colName === 'settings') {
        await security.demandPermission(opCtx, `api:${operationCollection.colName}:admin`);
      } else {
        await security.demandPermission(opCtx, `api:${operationCollection.colName}:read`);
      }

      const fieldsProjector = new FieldsProjector(req.query.fields);

      await history(opCtx, fieldsProjector);

    } catch (err) {
      console.error(err);
      if (!res.headersSent) {
        if (storageFailure.answer(res, operationCollection, err)) return;
        return opTools.sendJSONStatus(res, apiConst.HTTP.INTERNAL_ERROR, apiConst.MSG.STORAGE_ERROR);
      }
    }
  };
}

module.exports = historyOperation;
