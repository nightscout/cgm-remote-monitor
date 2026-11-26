'use strict';

const moment = require('moment');

// Declared single values (declared-types-trusted): arrays and objects are refused
// on every transport, including import and restore, which report the document.
const scalar = new Set(['_id', 'identifier', 'type', 'eventType', 'enteredBy', 'device', 'units',
  'syncIdentifier', 'id', 'uuid', 'NSCLIENT_ID', 'isValid']);
const iso = new Set(['created_at', 'dateString', 'sysTime', 'startDate']);
const epochs = new Set(['date', 'mills', 'srvModified', 'srvCreated']);
const numeric = new Set(['sgv', 'mbg', 'insulin', 'carbs', 'duration', 'rate', 'absolute']);
const byCollection = {
  entries: new Set(['utcOffset', 'noise', 'filtered', 'unfiltered', 'rssi', 'slope', 'intercept', 'scale']),
  treatments: new Set(['utcOffset', 'glucose', 'protein', 'fat', 'percent', 'targetTop', 'targetBottom',
    'absorptionTime', 'preBolus', 'splitNow', 'splitExt', 'relative', 'enteredinsulin',
    'durationInMilliseconds', 'durationInMillis', 'endmills', 'insulinNeedsScaleFactor']),
  food: new Set(['portion', 'fat', 'protein', 'energy', 'gi', 'utcOffset'])
};
const socketTreatmentAmounts = new Set(['insulin', 'carbs', 'percent', 'absolute', 'duration']);
const decimal = /^-?\d+(?:\.\d+)?$/;
const epoch = value => Number.isSafeInteger(value) && Math.abs(value) <= 8640000000000000;

function number (value) {
  if (typeof value === 'string' && decimal.test(value.trim())) return Number(value.trim());
  return value;
}

// Only top-level fields have this contract. Inspect the submitted document before
// date parsing, identifier cleanup or storage defaults. Apply conversions together.
function normalize (doc, collection, { transfer = false, patch = false, allowIsoDate = false, socketAdd = false } = {}) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return [];
  const changes = {};
  const problems = [];
  for (const [field, value] of Object.entries(doc)) {
    if (patch && value === null) continue; // JSON Merge Patch removes the field.
    // BF-09: these socket treatment values carry no amount for resend matching.
    if (socketAdd && collection === 'treatments' && socketTreatmentAmounts.has(field)
        && (value === false || value === null)) continue;
    let reason;
    if (iso.has(field)) {
      if (typeof value === 'string' && moment.parseZone(value, moment.ISO_8601, true).isValid()) continue;
      const ms = number(value);
      if (transfer && epoch(ms)) changes[field] = new Date(ms).toISOString();
      else reason = 'an ISO 8601 date string';
    } else if (epochs.has(field)) {
      let ms = number(value);
      if (transfer && typeof ms === 'string') {
        const parsed = moment.parseZone(ms, moment.ISO_8601, true);
        if (parsed.isValid()) ms = parsed.valueOf();
      }
      // v3 POST/PUT still parse the wire timestamp and infer its UTC offset.
      if (allowIsoDate && field === 'date' && typeof ms === 'string'
          && moment.parseZone(ms, moment.ISO_8601, true).isValid()) continue;
      if (epoch(ms)) changes[field] = ms;
      else reason = 'milliseconds since the Unix epoch';
    } else if (numeric.has(field) || byCollection[collection]?.has(field)) {
      const parsed = number(value);
      if (Number.isFinite(parsed)) changes[field] = parsed;
      else reason = 'a finite decimal number';
    } else if (scalar.has(field) && value !== null && typeof value === 'object') {
      reason = 'a scalar value';
    } else if (transfer && field === 'identifier' && value !== null && typeof value !== 'string') {
      // API v3 declares a string identifier. An imported or restored document
      // carrying another type is reported rather than stored.
      reason = 'a string';
    }
    if (reason) problems.push({ field, rule: 'clinical-field', message: field + ' must be ' + reason });
  }
  if (!problems.length) Object.assign(doc, changes);
  return problems;
}

// Top-level fields whose declared type is one value in every collection: every
// transport refuses an array or object there, so storage and queries assume it.
function singleValue (field) {
  return scalar.has(field) || iso.has(field) || epochs.has(field) || numeric.has(field);
}

module.exports = { normalize, singleValue };
