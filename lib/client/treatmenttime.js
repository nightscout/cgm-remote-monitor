'use strict';

/*
 * What to write when a treatment's time is changed from the page.
 *
 * The page's treatment objects are not the stored documents. By the time a
 * treatment is drawn it also carries fields Nightscout derived while loading
 * or drawing it, and every time-derived one holds the ORIGINAL time:
 *
 *   mills     lib/data/ddata.js processRawDataForRuntime, from created_at
 *   endmills  the same function (records with a duration) and
 *             lib/profilefunctions.js updateTreatments (temp basals)
 *   date      lib/client/renderer.js getOrAddDate: a Date built from mills
 *   mgdl      lib/data/treatmenttocurve.js: the glucose at the old time, for
 *             the glyph's height
 *   scaled    lib/sandbox.js scaleEntry, from mgdl
 *   cuttedby, cutting
 *             lib/data/ddata.js processDurations (profile switches and temp
 *             basals), which the page runs on its own objects
 *
 * A stored `mills` or `endmills` is kept as-is when the server loads the
 * record (ddata derives them only when absent), so writing one back freezes
 * the record at the old time for IOB, COB and the chart.
 *
 * `date` needs one more step. The page adds it as a Date object. Everything
 * that arrives over the socket is JSON, so a `date` that is NOT a Date object
 * came from storage: API v3 stores its canonical time there as epoch
 * milliseconds. A stored `date` is therefore moved with the record (as a
 * number, the shape API v3 writes) rather than dropped.
 */

var recordNumbers = require('../client-core/careportal/normalize-treatment').recordNumbers;

var DERIVED_FIELDS = ['mills', 'endmills', 'mgdl', 'scaled', 'cuttedby', 'cutting'];

// The identities a client or API v3 gives a record: lib/server/treatment-
// fallback-key.js CLIENT_IDS (Loop `syncIdentifier`, Trio `id`, xDrip+ `uuid`,
// NSClient `NSCLIENT_ID`) plus API v3's `identifier`. They name the original
// record, so the new record a split stores must not carry them: two stored
// records with one identity are matched as one by a re-send and by API v3.
var IDENTITY_FIELDS = ['_id', 'syncIdentifier', 'id', 'uuid', 'NSCLIENT_ID', 'identifier'];

// Cleared on the stored record when its time changes. A stored copy of any of
// these can only have come from an earlier write of the page's own object (no
// uploader sends them on a treatment), and each one holds the old time or the
// glucose at the old time.
var CLEARED_ON_TIME_CHANGE = { mills: 1, endmills: 1, mgdl: 1, scaled: 1 };

function hasStoredDate (treatment) {
  return Object.prototype.hasOwnProperty.call(treatment, 'date')
    && treatment.date !== null
    && treatment.date !== undefined
    && !(treatment.date instanceof Date);
}

function storedDateDisagrees (treatment, whenMs) {
  if (!hasStoredDate(treatment)) return false;
  var d = treatment.date;
  var ms = typeof d === 'number' ? d : Date.parse(d);
  if (!Number.isFinite(ms) && /^\d+$/.test(String(d))) ms = Number(d);
  return ms !== whenMs;
}

/**
 * The new record for "Move insulin" / "Move carbs": the stored fields of the
 * treatment, without the half that stays behind, without the original's
 * identity and without anything the page derived. Null when the amount being
 * moved holds no number: the copy would leave it out, and taking it off the
 * original would then lose it.
 */
function splitRecord (treatment, removeField, newTime) {
  var copy = JSON.parse(JSON.stringify(treatment));
  IDENTITY_FIELDS.forEach(function drop (field) { delete copy[field]; });
  delete copy[removeField];
  DERIVED_FIELDS.forEach(function drop (field) { delete copy[field]; });
  if (hasStoredDate(treatment)) {
    copy.date = newTime.getTime();
  } else {
    delete copy.date;
  }
  copy.created_at = newTime.toISOString();
  // A number field stored as text by an older version ('.5', '1e1') is
  // written as a number; one that holds no number stays on the original only.
  var numbers = recordNumbers(copy);
  return numbers.dropped.indexOf(removeField === 'insulin' ? 'carbs' : 'insulin') < 0 ? numbers.record : null;
}

/**
 * What went wrong with a socket write, from its reply, or null when it was
 * stored: dbUpdate and dbUpdateUnset answer { result: 'success' }, or a
 * refusal { result: 'Refused', refused }; dbAdd answers [record] with its _id.
 * A dbAdd matched to `original` itself stored no new record.
 */
function writeFailure (reply, original) {
  var item = Array.isArray(reply) ? reply[0] : reply;
  if (item && item.result === 'success') return null;
  if (Array.isArray(reply) && reply.length === 1 && item && item._id != null && !item.refused && !item.failed) {
    return original && String(item._id) === String(original._id) ? 'matched the original record' : null;
  }
  var answer = item && (item.refused || item.failed);
  return (answer && answer.message) || (item && item.result) || 'no record stored';
}

/**
 * Whether a failed reply says the server wrote nothing: a refusal it gives
 * before writing (lib/server/socket-write-handlers.js checkConditions, a
 * refused slot), nothing stored, or a dbAdd matched to the original. 'Unable
 * to process ...', a failed slot and no reply at all may have been written.
 */
function unwritten (reply) {
  var item = Array.isArray(reply) ? reply[0] : reply;
  if (Array.isArray(reply) && !reply.length) return true;
  return !!item && (!!item.refused || item._id != null || /^(Not |Invalid|Missing|Wrong)/.test(item.result));
}

var WRITE_ATTEMPTS = 3;

/**
 * Sends a write that can be repeated safely (an update, an unset or a remove
 * by _id) until it is stored, up to WRITE_ATTEMPTS times a second apart.
 * `send(name, data, done)` sends it and calls done with the reply. done gets
 * null, or the last failure and whether any attempt may have been written.
 */
function retryWrite (send, name, data, done, wait) {
  var attempt = 0;
  var maybeWritten = false;
  (function next () {
    send(name, data, function (reply) {
      var failure = writeFailure(reply);
      if (!failure) return done(null);
      maybeWritten = maybeWritten || !unwritten(reply);
      if (++attempt < WRITE_ATTEMPTS) return (wait || setTimeout)(next, 1000);
      done(failure, maybeWritten);
    });
  })();
}

/**
 * The $set and $unset for moving a stored treatment to `newTime` (plain Move),
 * or, with `newTime` omitted, for keeping it at its own created_at (the half a
 * split leaves behind). A stale stored mills/endmills/mgdl/scaled is cleared
 * and a stored date is set to the same time, so moving an already-damaged
 * record repairs it.
 */
function timeFields (treatment, newTime) {
  var set = {};
  var whenMs;
  if (newTime) {
    set.created_at = newTime.toISOString();
    whenMs = newTime.getTime();
  } else {
    whenMs = Date.parse(treatment.created_at);
  }
  if (hasStoredDate(treatment) && Number.isFinite(whenMs) && (newTime || storedDateDisagrees(treatment, whenMs))) {
    set.date = whenMs;
  }
  return { set: set, unset: Object.assign({}, CLEARED_ON_TIME_CHANGE) };
}

/**
 * For an edit form that sends the whole record back (the report editor's
 * PUT /api/v1/treatments): drop the same fields and move a stored date to the
 * edited time.
 */
function alignEditedRecord (record, eventTime) {
  Object.keys(CLEARED_ON_TIME_CHANGE).forEach(function drop (field) { delete record[field]; });
  var ms = new Date(eventTime).getTime();
  if (hasStoredDate(record) && Number.isFinite(ms)) {
    record.date = ms;
  }
  return record;
}

module.exports = {
  DERIVED_FIELDS: DERIVED_FIELDS
  , hasStoredDate: hasStoredDate
  , splitRecord: splitRecord
  , writeFailure: writeFailure
  , unwritten: unwritten
  , retryWrite: retryWrite
  , timeFields: timeFields
  , alignEditedRecord: alignEditedRecord
};
