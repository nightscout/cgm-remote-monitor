'use strict';

const apiConst = require('../const.json')
  , stringTools = require('./stringTools')
  , clinicalFields = require('../../server/clinical-fields')
  , writeValidation = require('../../server/write-validation')
  , { mealComponents } = require('../../server/treatment-fallback-key')
  , {createHash} = require('node:crypto')
  , uuidNamespace = Buffer.from("NightscoutRocks!", "ascii") // persisted Nightscout namespace
  ;


function sendJSON ({ res, result, status, fields }) {

  const json = {
    status: status || apiConst.HTTP.OK,
    result: result
  };

  if (result) {
    json.result = result
  }

  if (fields) {
    Object.assign(json, fields);
  }

  res.status(json.status).json(json);
}


function sendJSONStatus (res, status, title, description, warning) {

  const json = {
    status: status
  };

  if (title) { json.message = title }

  if (description) { json.description = description }

  // Add optional warning message.
  if (warning) { json.warning = warning; }

  res.status(status)
    .json(json);

  return title;
}


/**
 * Validate document's common fields
 * @param {Object} doc
 * @param {any} res
 * @param {Object} options
 * @returns {any} - string with error message if validation fails, true in case of success
 */
function validateCommon (doc, res, options) {

  const { isPatching } = options || {};


  if ((!isPatching || typeof(doc.date) !== 'undefined')

    && (!Number.isFinite(doc.date) // fractional-epoch-date; lib/server/clinical-fields.js bounds it first
      || doc.date <= apiConst.MIN_TIMESTAMP)
  ) {
    return sendJSONStatus(res, apiConst.HTTP.BAD_REQUEST, apiConst.MSG.HTTP_400_BAD_FIELD_DATE);
  }


  if ((!isPatching || typeof(doc.utcOffset) !== 'undefined')

    && (typeof(doc.utcOffset) !== 'number'
      || doc.utcOffset < apiConst.MIN_UTC_OFFSET
      || doc.utcOffset > apiConst.MAX_UTC_OFFSET)
  ) {
    return sendJSONStatus(res, apiConst.HTTP.BAD_REQUEST, apiConst.MSG.HTTP_400_BAD_FIELD_UTC);
  }


  if ((!isPatching || typeof(doc.app) !== 'undefined')

    && (typeof(doc.app) !== 'string'
        || stringTools.isNullOrWhitespace(doc.app))
  ) {
    return sendJSONStatus(res, apiConst.HTTP.BAD_REQUEST, apiConst.MSG.HTTP_400_BAD_FIELD_APP);
  }

  return true;
}


/**
 * Apply the WRITE_VALIDATION domain rules (lib/server/write-validation.js)
 * to a treatment about to be stored.
 * @param {Object} opCtx
 * @param {Object} doc - the document as sent (a patch: the fields sent)
 * @param {Object} options - storageDoc: the stored document a patch applies to
 * @returns {any} - string with error message if validation fails, true in case of success
 */
function validateDomain (opCtx, doc, options) {

  const { env, res, col } = opCtx;
  const { storageDoc } = options || {};
  const mode = writeValidation.mode(env);

  if (mode === 'off' || !col || col.colName !== 'treatments')
    return true;

  if (storageDoc && !writeValidation.touchesDomain(doc))
    return true;

  const {target, problems} = writeValidation.candidate(doc, storageDoc);

  if (problems.length === 0) {
    if (mode === 'reject') {
      const units = target.units;
      writeValidation.normalizeUnits(target);
      // PATCH may omit eventType: use the merged record's type, and copy
      // only the canonical units back to the fields that will be persisted.
      if (target.units !== units) doc.units = target.units;
    }
    return true;
  }

  if (mode === 'log') {
    console.warn(writeValidation.logLine('API v3', target, problems));
    return true;
  }

  return sendJSONStatus(res, apiConst.HTTP.BAD_REQUEST,
    'Temporary Target: ' + writeValidation.describe(problems));
}


/**
 * Calculate identifier for the document
 * @param {Object} doc
 * @param {Object} [options] legacyMeal reproduces the pre-v16 key for compatibility
 * @returns string
 */
function calculateIdentifier (doc, { legacyMeal = false } = {}) {
  if (!doc)
    return undefined;

  let key = doc.device + '_' + doc.date;
  if (doc.eventType) {
    key += '_' + doc.eventType;
  }

  // AAPS uploads meal insulin and carbs as separate records at the same time.
  // Use their component names, not their editable amounts, to keep IDs distinct
  // while allowing retries and amount corrections to find the original record.
  if (doc.eventType === 'Meal Bolus' && !legacyMeal) {
    // Reserve the unsuffixed key for existing v15 records, even on an
    // upload that has neither amount.
    key += '_' + (mealComponents(doc).join('_') || 'none');
  }

  // UUID v5: SHA-1(namespace bytes + UTF-8 name), then version/variant bits.
  // Keep rejection of lone surrogates; Buffer encoding would replace them.
  if (!key.isWellFormed()) throw new URIError('URI malformed');
  const bytes = createHash('sha1').update(uuidNamespace).update(key, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}


// An edit by ID preserves the original ID even when the components change.
// These are the only v16 keys a meal at this device and time could have had.
function mealIdentifiers (doc) {
  const base = { device: doc.device, date: doc.date, eventType: 'Meal Bolus' };
  return [{}, { insulin: 1 }, { carbs: 1 }, { insulin: 1, carbs: 1 }]
    .map(amounts => calculateIdentifier({ ...base, ...amounts }));
}

/**
 * API v3 addresses a record by `identifier`; `_id` is the storage key the
 * server assigns, so a body that carries one, in any form, is refused with
 * 400 and nothing is written (BF-170). Before, create stored a 24-hex `_id`
 * as a string and answered 500 for `{"$oid": ...}`. API v1 keeps its own
 * `_id` handling. Returns true when the request was refused.
 * @param {Object} doc
 * @param {Object} res
 */
function refuseClientId (doc, res) {
  if (!Object.prototype.hasOwnProperty.call(doc, '_id'))
    return false;
  sendJSONStatus(res, apiConst.HTTP.BAD_REQUEST, apiConst.MSG.HTTP_400_CLIENT_ID);
  return true;
}


/**
 * Validate identifier in the document
 * @param {Object} doc
 * @param {string} [collection] Only treatment records use component-specific IDs.
 */
function resolveIdentifier (doc, collection) {

  // A client may name the record with its own identifier; it is kept as sent
  // and is not logged (BF-186). One is computed only when none is sent.
  if (!doc.identifier) {
    doc.identifier = calculateIdentifier(doc, { legacyMeal: collection !== 'treatments' });
  }
}


function refuseClinicalFields (opCtx, doc, patch = false) {
  const problems = clinicalFields.normalize(doc, opCtx.col.colName, { patch, api3: true });
  if (!problems.length) return false;
  const messages = { date: apiConst.MSG.HTTP_400_BAD_FIELD_DATE, identifier: apiConst.MSG.HTTP_400_BAD_FIELD_IDENTIFIER };
  const message = problems.length === 1 && messages[problems[0].field];
  sendJSONStatus(opCtx.res, apiConst.HTTP.BAD_REQUEST, message || 'record: ' + writeValidation.describe(problems));
  return true;
}

// entries-key-collision-replies: a PUT or PATCH that would move a record onto
// another record's (date, type) is refused by storage's unique key
// (lib/storage/postgres-entries-write.js marks it status 409). Answers true
// when it sent that 409.
function sendKeyConflict (err, res) {
  const conflict = err && err.code === 11000 && err.status === 409 ? err
    : err && err.cause && err.cause.code === 11000 && err.cause.status === 409 ? err.cause : null;
  if (!conflict || res.headersSent) return false;
  sendJSONStatus(res, apiConst.HTTP.CONFLICT, 'Another record holds this date and type');
  return true;
}

module.exports = {
  sendKeyConflict,
  refuseClinicalFields,
  sendJSON,
  sendJSONStatus,
  validateCommon,
  validateDomain,
  calculateIdentifier,
  mealIdentifiers,
  resolveIdentifier,
  refuseClientId
};
