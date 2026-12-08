'use strict';

// The portable per-tenant archive (legacy move loader, queue item BFQ-CAP02;
// coordinator ruling 2026-11-27). Core owns this contract: the manifest, the
// per-domain field encoding, checksums and compression. One directory holds
// one tenant:
//
//   MANIFEST.json        this module's schema
//   SHA256SUMS           `sha256sum -c` form over every other file
//   <domain>.csv.zst     one CSV row per document, columns per ENCODINGS
//   refused.jsonl        documents the transform or the lean writer refused:
//                        collection, _id, path and reason, never values
//
// Rows carry the tenant UUID only in the manifest and labels as text, never an
// installation's integer tenant or label keys. Compression is a manifest field
// (`zstd` through node:zlib), not the archive identity. The capacity harness
// shares this format and ./codec.js; its empty-database restore stays outside
// the product (ruling: share the contract, not the superuser restore).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const leanCodec = require('../storage/lean-clinical-codec');
const leanLayout = require('../storage/lean-clinical-layout');

const FORMAT = 'nightscout-tenant-archive';
// v2 can carry fractional lean dates and another physical ID kind. A v1
// loader must reject it before staging instead of interpreting it as v1 data.
const VERSION = 2;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DOMAINS = Object.freeze(['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity']);

// The record time a window selects on, as the comparator reads it (LM-D
// COLLECTIONS): entries by numeric `date`, the others by the instant of
// `created_at`. profile and food are small and not time-windowed: a window
// load carries them whole and a window repair replaces them whole.
const WINDOW_FIELD = Object.freeze({ entries: 'date', treatments: 'created_at', devicestatus: 'created_at', activity: 'created_at', profile: null, food: null });

const lean = domain => ['tagged_id', ...leanCodec.columns[domain].filter(c => c !== '_id')];
// Each encoding's CSV columns after `ord` (the source order, kept as resend order).
const ENCODINGS = Object.freeze({
  'lean-clinical-v1': domain => lean(domain),
  'document-v1': () => ['id_kind', 'doc']
});
const ENCODING_OF = Object.freeze({ entries: 'lean-clinical-v1', treatments: 'lean-clinical-v1', devicestatus: 'document-v1', profile: 'document-v1', food: 'document-v1', activity: 'document-v1' });

function columns (domain) {
  return ['ord', ...ENCODINGS[ENCODING_OF[domain]](domain)];
}
// Label columns hold text in the archive; the import interns them.
function labels (domain) {
  return ENCODING_OF[domain] === 'lean-clinical-v1' ? { ...leanLayout.labels[domain] } : {};
}

const fail = (code, detail) => Object.assign(new Error(code), { code, ...(detail === undefined ? {} : { detail }) });

function csvField (value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw fail('ARCHIVE_NUMBER');
    return String(value);
  }
  if (Buffer.isBuffer(value)) return '\\x' + value.toString('hex');
  if (typeof value === 'object') value = JSON.stringify(value);
  return '"' + String(value).replaceAll('"', '""') + '"';
}
const csvRow = fields => fields.map(csvField).join(',') + '\n';

function sha256File (file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', chunk => hash.update(chunk)).on('end', () => resolve(hash.digest('hex')));
  });
}

// Every file the manifest names, then the manifest, under SHA256SUMS. Nothing
// else in the directory is read.
async function writeSums (dir, names) {
  const lines = [];
  for (const name of [...names, 'MANIFEST.json']) lines.push((await sha256File(path.join(dir, name))) + '  ' + name);
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), lines.join('\n') + '\n');
}

// Verify every checksum before any byte of data is used; returns the manifest.
async function verify (dir, { tenant } = {}) {
  let sums;
  try { sums = fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8'); } catch { throw fail('ARCHIVE_SUMS_MISSING'); }
  const listed = new Map();
  for (const line of sums.split('\n').filter(Boolean)) {
    const m = /^([0-9a-f]{64}) {2}([A-Za-z0-9._-]+)$/.exec(line);
    if (!m || listed.has(m[2])) throw fail('ARCHIVE_SUMS_FORMAT');
    listed.set(m[2], m[1]);
  }
  const bytes = fs.readFileSync(path.join(dir, 'MANIFEST.json'));
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  if (listed.get('MANIFEST.json') !== sha256) throw fail('ARCHIVE_CHECKSUM', 'MANIFEST.json');
  const manifest = validate(JSON.parse(bytes));
  const files = [...DOMAINS.map(domain => manifest.domains[domain].file), manifest.refused.file, 'MANIFEST.json'];
  if (listed.size !== files.length || files.some(name => !listed.has(name))) throw fail('ARCHIVE_SUMS_COVERAGE');
  if (tenant !== undefined && manifest.tenant !== tenant) throw fail('ARCHIVE_TENANT_MISMATCH');
  for (const name of files) {
    if (name === 'MANIFEST.json') continue;
    const sum = listed.get(name);
    let actual;
    try { actual = await sha256File(path.join(dir, name)); } catch { throw fail('ARCHIVE_FILE_MISSING', name); }
    if (actual !== sum) throw fail('ARCHIVE_CHECKSUM', name);
  }
  const contentSha256 = crypto.createHash('sha256').update(JSON.stringify(files.map(name => [name, listed.get(name)]))).digest('hex');
  const refusalsSha256 = listed.get(manifest.refused.file);
  return { manifest, sha256, contentSha256, refusalsSha256 };
}

async function readRefusals (dir, { count, sha256, limit = Infinity }) {
  const file = path.join(dir, 'refused.jsonl');
  const stream = fs.createReadStream(file);
  const hash = crypto.createHash('sha256');
  stream.on('data', chunk => hash.update(chunk));
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const entries = [];
  let seen = 0;
  try {
    for await (const line of lines) {
      let row;
      try { row = JSON.parse(line); } catch { throw fail('ARCHIVE_REFUSAL_FORMAT'); }
      if (!row || !DOMAINS.includes(row.collection) || typeof row.path !== 'string' || typeof row.reason !== 'string') {
        throw fail('ARCHIVE_REFUSAL_FORMAT');
      }
      if (entries.length < limit) entries.push(row);
      seen++;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  if (seen !== count) throw fail('ARCHIVE_REFUSAL_COUNT');
  if (sha256 !== undefined && hash.digest('hex') !== sha256) throw fail('ARCHIVE_CHECKSUM', 'refused.jsonl');
  return entries;
}

function validate (m) {
  const ok = m && m.format === FORMAT && [1, VERSION].includes(m.version) && UUID.test(m.tenant || '') &&
    m.compression === 'zstd' && m.domains && typeof m.domains === 'object' &&
    (m.window === null || (m.window && Number.isSafeInteger(m.window.from) && Number.isSafeInteger(m.window.to) && m.window.from < m.window.to)) &&
    m.refused && m.refused.file === 'refused.jsonl' && Number.isSafeInteger(m.refused.count) && m.refused.count >= 0;
  if (!ok) throw fail('ARCHIVE_MANIFEST');
  const names = Object.keys(m.domains);
  if (names.length !== DOMAINS.length || DOMAINS.some(d => !names.includes(d))) throw fail('ARCHIVE_MANIFEST_DOMAINS');
  for (const domain of DOMAINS) {
    const d = m.domains[domain];
    // Column names are checked against core's encoding: the import quotes
    // identifiers from core's own column list only, never from artifact text.
    if (!d || d.encoding !== ENCODING_OF[domain] || d.file !== domain + '.csv.zst' || !Number.isSafeInteger(d.rows) || d.rows < 0 ||
        JSON.stringify(d.columns) !== JSON.stringify(columns(domain))) throw fail('ARCHIVE_MANIFEST_DOMAIN', domain);
    if (m.version === VERSION && (!Number.isSafeInteger(d.scanned) || !Number.isSafeInteger(d.outside) ||
      !Number.isSafeInteger(d.read) || !Number.isSafeInteger(d.refused) || d.outside < 0 || d.refused < 0 || d.scanned !== d.outside + d.read ||
      d.read !== d.rows + d.refused)) throw fail('ARCHIVE_MANIFEST_COUNTS', domain);
  }
  if (m.version === VERSION && DOMAINS.reduce((count, domain) => count + m.domains[domain].refused, 0) !== m.refused.count) {
    throw fail('ARCHIVE_MANIFEST_COUNTS', 'refused');
  }
  return m;
}

module.exports = { FORMAT, VERSION, DOMAINS, WINDOW_FIELD, ENCODING_OF, columns, labels, csvRow, csvField, sha256File, writeSums, verify, readRefusals, validate, fail, UUID };
