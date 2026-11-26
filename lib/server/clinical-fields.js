'use strict';

const moment = require('moment');

const scalar = new Set(['_id', 'identifier', 'type', 'eventType', 'enteredBy', 'device', 'units']);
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
    } else if (!transfer && collection === 'treatments' && field === 'syncIdentifier' && Array.isArray(value)) {
      // A submitted fallback key must name one identity. Historical artifacts keep the stored BSON value.
      reason = 'a single value';
    } else if (scalar.has(field) && value !== null && typeof value === 'object') {
      reason = 'a scalar value';
    }
    if (reason) problems.push({ field, rule: 'clinical-field', message: field + ' must be ' + reason });
  }
  if (!problems.length) Object.assign(doc, changes);
  return problems;
}

module.exports = { normalize };
