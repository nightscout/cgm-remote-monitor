'use strict';

const moment = require('moment');
const { parseToMoment } = require('../api3/shared/dateTools');
const { components: { schemas: v1 } } = require('./swagger.json');
const { components: { schemas: v3 } } = require('../api3/swagger.json');

const scalarTypes = new Set(['string', 'number', 'integer', 'boolean']);
const collections = {
  entries: ['Entry', 'Entry'],
  treatments: ['Treatment', 'Treatment'],
  devicestatus: ['Devicestatus', 'DeviceStatus'],
  profile: ['Profile', 'Profile'],
  activity: ['Activity'],
  food: ['Food', 'Food'],
  settings: [null, 'Settings']
};

// Shared fields and the write-time types of legacy timestamp fields.
const common = {
  type: 'string', units: 'string', enteredBy: 'string', eventType: 'string',
  syncIdentifier: 'identifier', id: 'identifier', uuid: 'identifier', NSCLIENT_ID: 'identifier',
  created_at: 'utc', dateString: 'utc', sysTime: 'utc', startDate: 'iso',
  date: 'epoch', mills: 'epoch', srvModified: 'epoch', srvCreated: 'epoch',
  sgv: 'number', mbg: 'number', insulin: 'number', carbs: 'number',
  duration: 'number', rate: 'number', absolute: 'number'
};
const legacy = {
  entries: { slope: 'number', intercept: 'number', scale: 'number' },
  treatments: {
    relative: 'number', absorptionTime: 'number', enteredinsulin: 'number',
    durationInMilliseconds: 'number', durationInMillis: 'number', endmills: 'number',
    insulinNeedsScaleFactor: 'number'
  }
};

// Text fields that API v1 refuses in any other type, null aside
// (lib/server/treatments.js validateDedupFields); every transport refuses the
// same, so a stored treatment's eventType is text or null. The read side
// tolerates other types already stored (lib/data/ddata.js).
const textOnly = { treatments: new Set(['eventType']) };

function scalarFields (schema) {
  const parts = schema?.allOf || [schema];
  const fields = Object.assign({}, ...parts.map(part => part?.properties));
  return Object.fromEntries(Object.entries(fields)
    .filter(([, field]) => scalarTypes.has(field.type) && !field.readOnly)
    .map(([name, field]) => [name, field.type]));
}

const base = scalarFields(v3.DocumentBase);
const baseFields = { ...base, ...common };
const fieldsByCollection = new Map(Object.entries(collections).map(([name, [legacySchema, currentSchema]]) =>
  [name, { ...base, ...scalarFields(v1[legacySchema]), ...scalarFields(v3[currentSchema]), ...common, ...legacy[name] }]));

const decimal = /^-?\d+(?:\.\d+)?$/;
const zone = /Z$|[+-](?:[01]\d|2[0-3])$|[+-](?:[01]\d|2[0-3]):?[0-5]\d$/;
const epoch = value => Number.isSafeInteger(value) && Math.abs(value) <= 8640000000000000;
const parseISO = value => moment.parseZone(value, moment.ISO_8601, true);
const isAbsentNumber = value => value === '' || value === false || value === null;

function number (value) {
  if (typeof value === 'string' && decimal.test(value.trim())) return Number(value.trim());
  return value;
}

// A decimal digit of any script but ASCII: Persian, Bengali, Devanagari, Burmese ...
const LOCALIZED_DIGITS = /[^\P{Nd}0-9]/u;
const LOCALIZED_DIGITS_ALL = /[^\P{Nd}0-9]/gu;

// The code point of the script's zero. Unicode encodes each script's digits as
// ten code points in order, zero first; where such tens adjoin, a whole number
// of them comes before this one.
function zeroOf (code) {
  let first = code;
  while (/\p{Nd}/u.test(String.fromCodePoint(first - 1))) first--;
  return code - (code - first) % 10;
}

// Digits of one script beside ASCII ones are read: a phone may write the offset
// in ASCII. Digits of two such scripts are left as sent, which no reader accepts.
function asciiTimestampDigits (value) {
  const zeros = new Set();
  const ascii = value.replace(LOCALIZED_DIGITS_ALL, digit => {
    const code = digit.codePointAt(0), zero = zeroOf(code);
    zeros.add(zero);
    return String(code - zero);
  });
  return zeros.size > 1 ? value : ascii;
}

function problem (field, message) {
  return { field, rule: 'clinical-field', message };
}

const schedules = ['basal', 'carbratio', 'sens', 'target_low', 'target_high'];
// The clock texts lib/profilefunctions.js timeStringToSeconds reads; it leaves seconds out.
const clock = /^([01]?\d|2[0-3]):([0-5]?\d)(?::[0-5]?\d|)$/;

// Where a profile write holds the start of a schedule entry: the object, and the
// names of its two time fields. Schedules are in the named profiles of `store`, at
// the top level of the older layout, or in an update's dotted keys.
function scheduleStarts (doc) {
  const starts = [];
  const entry = (at, holder, time = 'time', seconds = 'timeAsSeconds') => starts.push({ at, holder, time, seconds });
  const schedule = (at, list) => Array.isArray(list) && list.forEach((one, i) => entry(`${at}[${i}]`, one));
  const profile = (prefix, one) => schedules.forEach(name => schedule(prefix + name, one?.[name]));

  if (doc.store && typeof doc.store === 'object' && !Array.isArray(doc.store)) {
    Object.entries(doc.store).forEach(([name, one]) => profile(`store.${name}.`, one));
  } else profile('', doc);

  for (const key of Object.keys(doc).filter(name => name.includes('.'))) {
    const path = key.split('.');
    const [name, index, field, ...deeper] = path[0] === 'store' ? path.slice(2) : path;
    if (name === undefined) profile(key + '.', doc[key]);
    else if (!schedules.includes(name) || deeper.length) continue;
    else if (index === undefined) schedule(key, doc[key]);
    else if (field === undefined) entry(key, doc[key]);
    else if (field === 'time' || field === 'timeAsSeconds') {
      // One of the two alone cannot be compared with the stored other.
      const at = key.slice(0, key.lastIndexOf('.'));
      const both = Object.hasOwn(doc, at + '.time') && Object.hasOwn(doc, at + '.timeAsSeconds');
      entry(at, both ? doc : null, at + '.time', at + '.timeAsSeconds');
    }
  }
  return starts;
}

// Seconds from midnight. Readable text decides, as for every reader in this server;
// `timeAsSeconds` decides without it. A number in `time` has no declared unit.
function startSeconds ({ holder, time, seconds }) {
  const text = typeof holder?.[time] === 'string' && clock.exec(asciiTimestampDigits(holder[time].trim()));
  const start = text ? text[1] * 3600 + text[2] * 60 : number(holder?.[seconds]);
  return Number.isInteger(start) && start >= 0 && start < 86400 && start % 60 === 0 ? start : null;
}

// Apart from the start times in a profile's schedules, only top-level fields have
// this contract. Inspect the submitted document before date parsing, identifier
// cleanup or storage defaults. Apply conversions together.
function normalize (doc, collection, {
  transfer = false, patch = false, api1 = false, api3 = false, localizedTimestampDigits = true
} = {}) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return [];
  const allowIsoDate = api3 && !patch;
  // Older xDrip+ builds format these v1 timestamps with the phone's digits.
  const transliterateCreatedAt = api1 && localizedTimestampDigits && (collection === 'treatments' || collection === 'activity');
  // Shipped entry writers stored fractional epoch milliseconds. Transfer
  // their BSON Double value and original time text without changing what
  // live routes admit or rounding a decimal string to invent a value.
  // fractional-epoch-date: live routes (v1, v3, socket) also admit a numeric
  // entry date with a fraction, stored as sent; their time text stays canonical.
  const fractionalDate = collection === 'entries' &&
    Number.isFinite(doc.date) && !Number.isInteger(doc.date) && Math.abs(doc.date) <= 8640000000000000;
  const fractionalEntryDate = transfer && fractionalDate;
  const fields = fieldsByCollection.get(collection) || baseFields;
  const changes = Object.create(null);
  const absent = [];
  const dates = {};
  const problems = [];
  for (const [field, value] of Object.entries(doc)) {
    // An update's dotted key ($set) would store an object under a declared
    // scalar field, which the field's own rule refuses.
    if (patch && field.includes('.') && Object.hasOwn(fields, field.slice(0, field.indexOf('.')))) {
      const head = field.slice(0, field.indexOf('.'));
      problems.push(problem(head, head + ' must be a scalar value'));
      continue;
    }
    if (!Object.hasOwn(fields, field)) continue;
    const type = fields[field];
    const numeric = type === 'epoch' || type === 'number' || type === 'integer';
    // An update removes a field sent as null (JSON Merge Patch), but for the
    // record's own times and offset: for these a null is absent, as on a create.
    if (patch && value === null && type !== 'epoch' && field !== 'utcOffset') continue;
    if (numeric && isAbsentNumber(value)) {
      absent.push(field);
      continue;
    }
    let reason;
    if (type === 'utc' || type === 'iso') {
      const timestamp = transliterateCreatedAt && field === 'created_at' && typeof value === 'string'
        ? asciiTimestampDigits(value) : value;
      const parsed = typeof timestamp === 'string' && parseISO(timestamp);
      if (parsed && parsed.isValid()) {
        if (type === 'utc') {
          if (/[T ]/.test(timestamp) && zone.test(timestamp)) dates[field] = parsed;
          else reason = 'an ISO 8601 date string with an explicit UTC offset';
        }
      } else if (transfer && epoch(number(value))) {
        dates[field] = moment.utc(number(value));
      } else {
        reason = 'an ISO 8601 date string';
      }
    } else if (numeric) {
      let parsed = number(value);
      if (type === 'epoch') {
        if (transfer && typeof parsed === 'string') {
          const iso = parseISO(parsed);
          if (iso.isValid()) parsed = iso.valueOf();
        }
        // v3 POST/PUT still parse the wire timestamp and infer its UTC offset.
        if (allowIsoDate && field === 'date' && typeof parsed === 'string' && parseISO(parsed).isValid()) continue;
        if (!epoch(parsed) && !(field === 'date' && fractionalDate)) reason = 'milliseconds since the Unix epoch';
      } else if (!Number.isFinite(parsed)) {
        reason = 'a finite decimal number';
      }
      if (!reason) changes[field] = parsed;
    } else if (value !== null && typeof value === 'object') {
      reason = 'a scalar value';
    } else if (!transfer && !api1 && value !== null && typeof value !== 'string' && textOnly[collection]?.has(field)) {
      // API v1 refuses these itself, with its own message and whole-batch
      // 400 (lib/server/treatments.js); a transfer keeps what a site stored.
      reason = 'a string';
    } else if (transfer && field === 'identifier' && value !== null && typeof value !== 'string') {
      // API v3 declares a string identifier. An imported or restored document
      // carrying another type is reported rather than stored.
      reason = 'a string';
    }
    if (reason) problems.push(problem(field, field + ' must be ' + reason));
  }
  // A profile's schedule entry holds its start twice, and apps differ in which one
  // they read: both are stored, equal. A transfer keeps what a site stored.
  const starts = collection === 'profile' && !transfer ? scheduleStarts(doc) : [];
  const unknown = starts.find(start => startSeconds(start) === null);
  if (unknown) {
    problems.push(problem(unknown.at, unknown.at + ' needs a start: time as "HH:MM", or timeAsSeconds in whole minutes'
      + ' from midnight (a dotted update sends both)'));
  }
  if (problems.length) return problems;

  if (collection === 'entries' && dates.dateString) {
    const time = dates.dateString.valueOf();
    const date = changes.date ?? doc.date;
    if (date === undefined || isAbsentNumber(date)) {
      if (!patch) changes.date = time;
    } else {
      const ms = allowIsoDate ? parseToMoment(date)?.valueOf() : date;
      if (Math.abs(time - ms) >= 1000) {
        return [problem('dateString', 'dateString and date must differ by less than one second')];
      }
    }
  }

  for (const [field, parsed] of Object.entries(dates)) {
    if (fractionalEntryDate && (field === 'dateString' || field === 'sysTime')) continue;
    changes[field] = parsed.toISOString();
  }
  const source = collection === 'entries' ? dates.dateString || dates.sysTime || dates.created_at
    : dates.created_at || dates.dateString || dates.sysTime;
  // Let the existing v3 date parser infer an offset from the submitted ISO date.
  const v3IsoDate = allowIsoDate && typeof doc.date === 'string' && doc.date !== '' && changes.date === undefined;
  // Legacy creates derive the offset from the same time text used for resend matching.
  const legacyTimeOffset = api1 && (
    (collection === 'entries' && (dates.dateString || dates.sysTime))
    || ((collection === 'treatments' || collection === 'devicestatus') && dates.created_at));
  const offset = source?.utcOffset() || 0;
  const providedOffset = doc.utcOffset !== undefined && !isAbsentNumber(doc.utcOffset);
  if (!(api3 && patch) && !v3IsoDate && (legacyTimeOffset || (offset && !providedOffset))) {
    changes.utcOffset = offset;
  }

  for (const start of starts) {
    const seconds = startSeconds(start), text = new Date(seconds * 1000).toISOString().slice(11, 16);
    // Already in sync: stored as sent. oref0 sends the seconds as text and compares what it reads back.
    if (start.holder[start.time] === text && number(start.holder[start.seconds]) === seconds) continue;
    start.holder[start.time] = text;
    start.holder[start.seconds] = seconds;
  }
  for (const field of absent) delete doc[field];
  Object.assign(doc, changes);
  return [];
}

// Top-level fields whose declared type is one value in every collection (the
// API v3 document base and the shared fields): every transport refuses an
// array or object there, so storage and queries assume it (declared-types-trusted).
function singleValue (field) {
  return Object.hasOwn(baseFields, field);
}

module.exports = { normalize, singleValue, LOCALIZED_DIGITS };
