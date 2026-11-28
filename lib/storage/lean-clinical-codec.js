'use strict';

const { encodeDocument, decodeDocument } = require('./postgres-identity');

const epoch = value => Number.isSafeInteger(value) && Math.abs(value) <= 8640000000000000;
const smallint = value => Number.isInteger(value) && value >= -32768 && value <= 32767;
// sys_time_offset (integer, CHECKed): a sysTime within one day of date derives from it.
const SYS_TIME_REACH = 86400000;
const withinDay = value => Number.isInteger(value) && value >= -SYS_TIME_REACH && value <= SYS_TIME_REACH;
const text = value => typeof value === 'string';
const common = [
  ['identifier', 'identifier', text],
  ['srvModified', 'srv_modified', epoch],
  ['srvCreated', 'srv_created', epoch],
  ['utcOffset', 'utc_offset', smallint]
];
const fields = {
  entries: [...common, ['date', 'date', epoch], ['sgv', 'sgv', smallint], ['type', 'type', text],
    ['direction', 'direction', text], ['device', 'device', text]],
  treatments: [...common, ['enteredBy', 'entered_by', text], ['eventType', 'event_type', text],
    ...['insulin', 'carbs', 'duration', 'rate', 'absolute'].map(field => [field, field, Number.isFinite])]
};

// Dictionary columns hold plain labels here. The storage adapter binds and resolves
// dictionary IDs on its own connection. Tenant identity and resend order are row metadata.
const columns = Object.freeze(Object.fromEntries(Object.entries(fields).map(([domain, mappings]) =>
  [domain, Object.freeze(['_id', ...mappings.map(([, col]) => col),
    ...(domain === 'treatments' ? ['created_ms'] : ['date_string_offset', 'sys_time_offset']), 'flags', 'extras'])])));

const DATE_STRING = 1, SYS_TIME = 2;
const CREATED_AT = 1, TREATMENT_DATE = 2, TIMESTAMP = 4;
const SAME_SERVER_STAMPS = 8;

function mappingsFor (domain) {
  if (!Object.hasOwn(fields, domain)) throw new TypeError('Unknown lean clinical domain');
  return fields[domain];
}

function packId (kind, id) {
  if (kind === 'string' && !id.isWellFormed()) throw new TypeError('String ID requires valid Unicode');
  return Buffer.concat([Buffer.from([kind === 'string' ? 0 : 1]), Buffer.from(id, kind === 'string' ? 'utf8' : 'hex')]);
}

function unpackId (value) {
  if (!Buffer.isBuffer(value) || value.length < 2) throw new TypeError('Invalid tagged ID');
  const bytes = value.subarray(1);
  if (value[0] === 0) {
    const id = bytes.toString('utf8');
    if (Buffer.from(id).equals(bytes)) return { id_kind: 'string', id };
  } else if (value[0] === 1 && bytes.length === 12) {
    return { id_kind: 'objectid', id: bytes.toString('hex') };
  }
  throw new TypeError('Invalid tagged ID');
}

function encodeId (id) {
  const stored = encodeDocument({ _id: id });
  return packId(stored.id_kind, stored.doc._id);
}

function decodeId (value) {
  const { id_kind, id } = unpackId(value);
  return decodeDocument({ id_kind, doc: { _id: id } })._id;
}

function encode (domain, document) {
  const mappings = mappingsFor(domain);
  const { doc, id_kind } = encodeDocument(document);
  const row = { _id: packId(id_kind, doc._id), flags: 0 };
  delete doc._id;
  for (const [field, col, accepts] of mappings) {
    row[col] = null;
    if (Object.hasOwn(doc, field) && accepts(doc[field])) {
      row[col] = doc[field];
      delete doc[field];
    }
  }
  if (row.srv_created !== null && row.srv_created === row.srv_modified) {
    row.flags |= SAME_SERVER_STAMPS;
    row.srv_created = null;
  }
  // Remove only an explicitly present, exactly reproducible field.
  function derive (field, expected, bit) {
    if (Object.hasOwn(doc, field) && doc[field] === expected) {
      row.flags |= bit;
      delete doc[field];
    }
  }
  if (domain === 'entries') {
    // canonical-date-text: a canonical dateString or sysTime within a smallint
    // of date is the flag plus its millisecond difference (NULL when equal).
    for (const [field, col, bit] of [['dateString', 'date_string_offset', DATE_STRING], ['sysTime', 'sys_time_offset', SYS_TIME]]) {
      row[col] = null;
      const value = doc[field];
      if (row.date === null || typeof value !== 'string') continue;
      const ms = Date.parse(value);
      if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value || !(field === 'sysTime' ? withinDay : smallint)(ms - row.date)) continue;
      row.flags |= bit;
      row[col] = ms === row.date ? null : ms - row.date;
      delete doc[field];
    }
  }
  if (domain === 'treatments') {
    row.created_ms = null;
    if (typeof doc.created_at === 'string') {
      // canonical-date-text: every transport stores created_at as the
      // instant's toISOString text, so the instant alone represents it.
      const parsed = Date.parse(doc.created_at);
      if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== doc.created_at) {
        throw Object.assign(new TypeError('lean treatments store canonical created_at text only'), { unsupported: true });
      }
      row.created_ms = parsed;
      derive('created_at', doc.created_at, CREATED_AT);
      derive('date', row.created_ms, TREATMENT_DATE);
      derive('timestamp', new Date(row.created_ms).toISOString(), TIMESTAMP);
    }
  }
  // SQL NULL means the column owns no value. A JSON null stays in extras,
  // as do false socket amounts, historical shapes, and unrecognised fields.
  row.extras = Object.keys(doc).length ? doc : null;
  return row;
}

// pg returns int8 as decimal strings by default.
function readEpoch (value) {
  const n = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
  if (!epoch(n)) throw new TypeError('Invalid stored clinical milliseconds');
  return n;
}

function decodeStored (domain, row) {
  const mappings = mappingsFor(domain);
  const { id_kind, id } = unpackId(row._id);
  const doc = { ...row.extras, _id: id };
  const flags = row.flags;
  const mask = SAME_SERVER_STAMPS | (domain === 'entries' ? DATE_STRING | SYS_TIME : CREATED_AT | TREATMENT_DATE | TIMESTAMP);
  if (!smallint(flags) || (flags & ~mask) !== 0) {
    throw new TypeError('Invalid lean clinical flags');
  }
  for (const [field, col, accepts] of mappings) {
    if (row[col] != null) doc[field] = accepts === epoch ? readEpoch(row[col]) : row[col];
  }
  if (flags & SAME_SERVER_STAMPS) doc.srvCreated = readEpoch(row.srv_modified);
  if (domain === 'entries' && (flags & (DATE_STRING | SYS_TIME))) {
    const date = readEpoch(row.date), at = offset => new Date(date + (offset == null ? 0 : Number(offset))).toISOString();
    if (flags & DATE_STRING) doc.dateString = at(row.date_string_offset);
    if (flags & SYS_TIME) doc.sysTime = at(row.sys_time_offset);
  }
  if (domain === 'treatments') {
    if (flags & (CREATED_AT | TREATMENT_DATE | TIMESTAMP)) {
      const ms = readEpoch(row.created_ms);
      if (flags & CREATED_AT) doc.created_at = new Date(ms).toISOString();
      if (flags & TREATMENT_DATE) doc.date = ms;
      if (flags & TIMESTAMP) doc.timestamp = new Date(ms).toISOString();
    }
  }
  return { id_kind, doc };
}

function decode (domain, row) {
  return decodeDocument(decodeStored(domain, row));
}

module.exports = { columns, encode, decode, decodeStored, encodeId, decodeId };
