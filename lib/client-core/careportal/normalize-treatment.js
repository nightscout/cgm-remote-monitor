'use strict';

/*
 * lib/client-core/careportal/normalize-treatment.js
 *
 * Pure normalization for careportal treatment data. Extracted from
 * the gatherData() closure in lib/client/careportal.js (Track 2 /
 * Phase 5a). The DOM-coupled adapter still reads the form values via
 * jQuery and assembles them into a `raw` object — this module then:
 *
 *   - finds the matching reason in inputMatrix and adds reasonDisplay
 *   - upconverts mmol target values to mg/dL (validate + send always
 *     work in mg/dL)
 *   - sets data.absolute when explicitly provided (supports temp-to-0)
 *   - resolves data.created_at from eventTime (or now)
 *   - drops profile when the event type doesn't support it
 *   - normalises Temp Basal and Temporary Target Cancel event names
 *   - copies splitNow/splitExt for Combo Bolus
 *   - rounds protein, fat and duration to whole numbers (wholeField)
 *   - strips empty / null / undefined fields from the result
 *
 * Behavior matches the original gatherData() exactly (same field
 * order, same special cases) so the legacy careportal.test.js and
 * the bundle pathway continue to behave identically.
 *
 * Signature:
 *   normalize(raw, opts)
 *     raw  — plain object with the fields read from the form
 *            (eventType, reason, glucose, targets, carbs, etc.) plus
 *            optional eventTime (Date), absolute (string), splitNow/
 *            splitExt (string).
 *     opts — { units, MMOL_TO_MGDL, inputMatrix, now }
 *
 * Returns a new plain object (does not mutate `raw`).
 */

var consts = require('../../constants');
var typedNumber = require('../typed-number');

function normalize(raw, opts) {
  opts = opts || {};
  var units = opts.units;
  var MMOL_TO_MGDL = opts.MMOL_TO_MGDL || consts.MMOL_TO_MGDL;
  var inputMatrix = opts.inputMatrix || {};
  var now = opts.now || new Date();

  // Shallow copy to avoid mutating the adapter's bag
  var data = {};
  Object.keys(raw).forEach(function (k) { data[k] = raw[k]; });

  // preBolus → integer or removed
  data.preBolus = parseInt(data.preBolus);
  if (isNaN(data.preBolus)) delete data.preBolus;

  // Reason lookup → reasonDisplay
  var reasons = [];
  if (Object.prototype.hasOwnProperty.call(inputMatrix, raw.eventType)) {

    reasons = inputMatrix[raw.eventType].reasons || [];
  }
  for (var i = 0; i < reasons.length; i++) {
    if (reasons[i] && reasons[i].name === raw.reason) {
      data.reasonDisplay = reasons[i].displayName;
      break;
    }
  }

  // A glucose value the form does not show for this event type was left over
  // from another event type and is not part of this treatment.
  if (inputMatrix[raw.eventType] && !inputMatrix[raw.eventType].bg) {
    delete data.glucose;
    delete data.glucoseType;
  }

  // mmol target → mg/dL (downstream code always assumes mg/dL). Once
  // converted, the record no longer says mmol: readers convert targets that
  // say mmol, and would convert these a second time. A glucose value entered
  // with the targets stays in the units it was typed in, so the label is
  // changed only when there is none.
  if (units === 'mmol') {
    var converted = false;
    if (data.targetTop !== '' && data.targetTop != null) { data.targetTop = data.targetTop * MMOL_TO_MGDL; converted = true; }
    if (data.targetBottom !== '' && data.targetBottom != null) { data.targetBottom = data.targetBottom * MMOL_TO_MGDL; converted = true; }
    if (converted && (data.glucose === '' || data.glucose == null)) data.units = 'mg/dl';
  }

  // absolute: only set when adapter explicitly passes a non-empty numeric string.
  // The adapter is responsible for reading $('#absolute').val() and forwarding
  // it via raw.absoluteRaw; this keeps the "0 is valid" case alive.
  if (raw.absoluteRaw !== undefined) {
    if (raw.absoluteRaw !== '' && !isNaN(raw.absoluteRaw)) {
      data.absolute = Number(raw.absoluteRaw);
    }
    delete data.absoluteRaw;
  }

  // created_at always present
  data.created_at = data.eventTime ? data.eventTime.toISOString() : now.toISOString();

  // profile is meaningless for event types that don't accept it
  if (inputMatrix[data.eventType] && !inputMatrix[data.eventType].profile) {
    delete data.profile;
  }

  // eventType fixups
  if (typeof data.eventType === 'string') {
    if (data.eventType.indexOf('Temp Basal') > -1) {
      data.eventType = 'Temp Basal';
    }
    if (data.eventType.indexOf('Temporary Target Cancel') > -1) {
      data.duration = 0;
      data.eventType = 'Temporary Target';
      data.targetBottom = '';
      data.targetTop = '';
    }
    if (data.eventType.indexOf('Combo Bolus') > -1) {
      data.splitNow = parseInt(raw.splitNowRaw) || 0;
      data.splitExt = parseInt(raw.splitExtRaw) || 0;
    }
  }
  delete data.splitNowRaw;
  delete data.splitExtRaw;

  WHOLE_FIELDS.forEach(function (key) {
    if (key in data) data[key] = wholeField(key, data[key]);
  });

  // Strip empty / null fields — same predicate the original used.
  var cleaned = {};
  Object.keys(data).forEach(function (key) {

    if (data[key] !== '' && data[key] !== null) {
      cleaned[key] = data[key];
    }

  });

  return cleaned;
}

// Treatment fields the server stores as numbers (lib/server/clinical-fields.js)
// that the Careportal and Bolus Wizard forms can send.
var NUMBER_FIELDS = ['glucose', 'carbs', 'protein', 'fat', 'insulin', 'duration', 'percent', 'absolute',
  'targetTop', 'targetBottom', 'preBolus', 'splitNow', 'splitExt', 'enteredinsulin', 'relative'];

// A finite number from a form or a stored record: number text as an older
// version stored it ('.5', '1e1'), or typed text (the percent may be '20,5%').
// Anything else is undefined.
function formNumber (value) {
  if (typeof value === 'string') {
    value = value.trim().replace(/%$/, '').trim();
    value = /^[\d.eE+-]+$/.test(value) ? Number(value) : typedNumber(value);
  }
  return typeof value === 'number' && isFinite(value) ? value : undefined;
}

// AndroidAPS 3.4 reads these as whole numbers, and one treatment with a decimal
// in them stops it loading the whole list.
var WHOLE_FIELDS = ['protein', 'fat', 'duration'];

// What a person typed in field `name`, as text rounded to a whole number if it
// is one of those fields. A duration above 0 stays at least 1 minute, because 0
// cancels. For typed values only: other apps store fractions of a minute.
function wholeField (name, value) {
  var n = WHOLE_FIELDS.includes(name) && formNumber(value);
  return n % 1 ? String(Math.round(n) || Number(name === 'duration' && n > 0)) : value;
}

// The form body writes numbers as text; write them without an exponent.
function decimalText (n) {
  var text = String(n);
  var e = text.indexOf('e');
  if (e < 0) return n;
  var sign = n < 0 ? '-' : '';
  var digits = text.slice(sign.length, e).replace('.', '');
  var point = 1 + Number(text.slice(e + 1));
  return point <= 0 ? sign + '0.' + new Array(1 - point).join('0') + digits
    : sign + digits + new Array(point - digits.length + 1).join('0');
}

// The send boundary for form-encoded treatment writes: splits a Combo Bolus,
// then writes each number field as decimal text and leaves out a field that
// holds no finite number. A Combo Bolus without a positive duration records
// the entered insulin and its immediate part, without an extended rate.
function forPost (data) {
  var out = {};
  Object.keys(data).forEach(function (k) { out[k] = data[k]; });
  if (out.eventType === 'Combo Bolus') {
    var entered = formNumber(out.insulin);
    var duration = formNumber(out.duration);
    delete out.relative;
    if (entered === undefined) {
      delete out.enteredinsulin;
    } else {
      out.enteredinsulin = entered;
      out.insulin = entered * out.splitNow / 100;
      if (duration > 0) out.relative = entered * out.splitExt / 100 / duration * 60;
    }
  }
  NUMBER_FIELDS.forEach(function (k) {
    if (!Object.prototype.hasOwnProperty.call(out, k)) return;
    var n = formNumber(out[k]);
    if (n === undefined) delete out[k];
    else out[k] = decimalText(n);
  });
  return out;
}

// Every treatment field the server stores as a number, other than the times
// (lib/server/clinical-fields.js; tests/client-core/record-numbers.test.js
// checks this list against it).
var RECORD_NUMBER_FIELDS = NUMBER_FIELDS.concat(['utcOffset', 'sgv', 'mbg', 'rate', 'absorptionTime',
  'durationInMilliseconds', 'durationInMillis', 'endmills', 'insulinNeedsScaleFactor']);

// For a JSON write of a stored record (the report editor, a chart split): a
// number field held as text is sent as a number; one that holds no number is
// left out and named in `dropped`. '', null and false are left as they are:
// the server reads them as no value.
function recordNumbers (record) {
  var out = Object.assign({}, record);
  var dropped = [];
  RECORD_NUMBER_FIELDS.forEach(function (k) {
    var v = out[k];
    if (!Object.prototype.hasOwnProperty.call(out, k) || v === '' || v === null || v === false) return;
    v = formNumber(v);
    if (v === undefined) {
      delete out[k];
      dropped.push(k);
    } else out[k] = v;
  });
  return { record: out, dropped: dropped };
}

module.exports = normalize;
module.exports.normalize = normalize;
module.exports.forPost = forPost;
module.exports.recordNumbers = recordNumbers;
module.exports.wholeField = wholeField;
module.exports.RECORD_NUMBER_FIELDS = RECORD_NUMBER_FIELDS;
