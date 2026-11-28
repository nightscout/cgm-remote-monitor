'use strict';

// Write one tenant's archive from a source producer (./sources). The producer
// interface is one method:
//
//   documents(domain, window|null) -> async iterable of source documents
//
// in source order, for the window widened as the adapter needs; this module
// cuts the window exactly (./format.js WINDOW_FIELD) and transforms each
// document (./transform.js). entries and treatments are encoded with core's
// lean codec (labels stay text); a document the lean writer refuses is
// listed with the transform's refusals, never dropped silently.
const fs = require('node:fs');
const path = require('node:path');
const leanCodec = require('../storage/lean-clinical-codec');
const { encodeDocument } = require('../storage/postgres-identity');
const format = require('./format');
const codec = require('./codec');
const { transform: defaultTransform, idText } = require('./transform');

function instant (domain, doc) {
  const field = format.WINDOW_FIELD[domain];
  const value = doc[field];
  if (domain === 'entries') return typeof value === 'number' && Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function encodeRow (domain, ord, doc) {
  if (format.ENCODING_OF[domain] === 'lean-clinical-v1') {
    const row = leanCodec.encode(domain, doc);
    row.tagged_id = row._id;
    return [ord, ...format.columns(domain).slice(1).map(col => row[col])];
  }
  const stored = encodeDocument(doc);
  return [ord, stored.id_kind, stored.doc];
}

// writeArchive({ tenant, source, out, window?, transform?, describe? }) -> { manifest, timings }
async function writeArchive ({ tenant, source, out, window = null, transform = defaultTransform, describe = {} }) {
  if (!format.UUID.test(tenant || '')) throw format.fail('ARCHIVE_TENANT');
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  if (fs.readdirSync(out).length) throw format.fail('ARCHIVE_OUT_NOT_EMPTY');
  const refusedFile = fs.createWriteStream(path.join(out, 'refused.jsonl'), { mode: 0o600 });
  let refusedCount = 0;
  const refused = (domain, id, detail) => {
    refusedCount++;
    refusedFile.write(JSON.stringify({ collection: domain, _id: id === undefined ? null : idText(id), path: detail.path, reason: detail.reason }) + '\n');
  };
  const domains = {};
  const timings = {};
  for (const domain of format.DOMAINS) {
    const began = performance.now();
    const file = domain + '.csv.zst';
    const sink = codec.writer(path.join(out, file));
    const windowed = window && format.WINDOW_FIELD[domain] ? window : null;
    let ord = 0, read = 0, refusedHere = 0;
    for await (const source0 of source.documents(domain, windowed)) {
      read++;
      const result = transform(source0);
      if (result.refused) { refusedHere++; refused(domain, source0 && source0._id, result.refused); continue; }
      const doc = result.doc;
      if (windowed) {
        const ms = instant(domain, doc);
        if (ms === null || ms < windowed.from || ms >= windowed.to) { read--; continue; }
      }
      let fields;
      try {
        fields = encodeRow(domain, ord + 1, doc);
      } catch (error) {
        if (error && (error.unsupported || error instanceof TypeError)) {
          refusedHere++;
          refused(domain, doc._id, { path: '', reason: 'lean writer: ' + error.message });
          continue;
        }
        throw error;
      }
      ord++;
      await sink.write(format.csvRow(fields));
    }
    const { rows, bytes } = await sink.end();
    domains[domain] = { encoding: format.ENCODING_OF[domain], file, columns: format.columns(domain), rows, bytes, read, refused: refusedHere,
      labels: format.labels(domain) };
    timings[domain] = { seconds: (performance.now() - began) / 1000, read };
  }
  await new Promise((resolve, reject) => refusedFile.end(error => error ? reject(error) : resolve()));
  const manifest = { format: format.FORMAT, version: format.VERSION, tenant, compression: 'zstd', window,
    exportedAt: new Date().toISOString(), source: describe, domains, refused: { file: 'refused.jsonl', count: refusedCount } };
  format.validate(manifest);
  fs.writeFileSync(path.join(out, 'MANIFEST.json'), JSON.stringify(manifest, null, 1) + '\n', { mode: 0o600 });
  await format.writeSums(out, [...Object.values(domains).map(d => d.file), 'refused.jsonl']);
  return { manifest, timings };
}

module.exports = { writeArchive, instant };
