'use strict';

// Write one tenant's portable archive. The source delivers documents in source
// order; the exporter derives window membership before encoding the accepted
// documents and records a refusal per document that cannot be represented.
const fs = require('node:fs');
const path = require('node:path');
const leanCodec = require('../storage/lean-clinical-codec');
const { encodeDocument, objectIdBytes } = require('../storage/postgres-identity');
const format = require('./format');
const codec = require('./codec');
const { transform: defaultTransform, describeId, sourceIdKind, sourceInstant } = require('./transform');

function instant (domain, doc) {
  const value = doc[format.WINDOW_FIELD[domain]];
  const ms = domain === 'entries' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function encodeRow (domain, ord, doc) {
  if (format.ENCODING_OF[domain] === 'lean-clinical-v1') {
    const row = leanCodec.encode(domain, doc);
    row.tagged_id = row._id;
    return [ord, ...format.columns(domain).slice(1).map(col => row[col])];
  }
  // C1(1), C4(1): stored device status (hot rows and sealed days) is keyed by
  // the 12-byte ObjectId; any other id is refused in the receipt (C4(4)), not
  // left for the import to fail on.
  if (domain === 'devicestatus') objectIdBytes(doc._id);
  const stored = encodeDocument(doc);
  return [ord, stored.id_kind, stored.doc];
}

async function writeArchive ({ tenant, source, out, window = null, transform = defaultTransform, describe = {} }) {
  if (!format.UUID.test(tenant || '')) throw format.fail('ARCHIVE_TENANT');
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  if (fs.readdirSync(out).length) throw format.fail('ARCHIVE_OUT_NOT_EMPTY');
  const refusedFile = await fs.promises.open(path.join(out, 'refused.jsonl'), 'wx', 0o600);
  let refusedCount = 0;
  const refused = async (domain, sourceDoc, detail) => {
    refusedCount++;
    await refusedFile.writeFile(JSON.stringify({ collection: domain, ...describeId(sourceDoc?._id), ...detail }) + '\n');
  };
  const domains = {};
  const timings = {};
  try {
    for (const domain of format.DOMAINS) {
      const began = performance.now();
      const file = domain + '.csv.zst';
      const sink = codec.writer(path.join(out, file));
      const field = format.WINDOW_FIELD[domain];
      const windowed = field ? window : null;
      const idTypes = Object.create(null);
      let ord = 0, scanned = 0, outside = 0, refusedHere = 0;
      for await (const sourceDoc of source.documents(domain, windowed)) {
        scanned++;
        if (describe.coverage === 'typed-scan') {
          const kind = sourceIdKind(sourceDoc?._id);
          idTypes[kind] = (idTypes[kind] || 0) + 1;
        }
        const sourceTime = windowed ? sourceInstant(sourceDoc, domain, field) : null;
        if (windowed && sourceTime !== null && (sourceTime < windowed.from || sourceTime >= windowed.to)) {
          outside++;
          continue;
        }
        const result = transform(sourceDoc, { collection: domain, representation: describe.coverage });
        // An uncertain source timestamp must block a destructive repair. Keep
        // the first concrete refusal when the transform identified one.
        const problem = result.refused || (windowed && (sourceTime === null || sourceTime !== instant(domain, result.doc))
          ? { path: field, reason: 'window membership could not be established', code: 'WINDOW_TIME_UNKNOWN' } : null);
        if (problem) {
          refusedHere++;
          await refused(domain, sourceDoc, problem);
          continue;
        }
        let fields;
        try {
          fields = encodeRow(domain, ord + 1, result.doc);
        } catch (error) {
          if (error && (error.unsupported || error instanceof TypeError)) {
            refusedHere++;
            await refused(domain, sourceDoc, { path: '', reason: 'writer: ' + error.message });
            continue;
          }
          throw error;
        }
        ord++;
        await sink.write(format.csvRow(fields));
      }
      const { rows, bytes } = await sink.end();
      domains[domain] = { encoding: format.ENCODING_OF[domain], file, columns: format.columns(domain), rows, bytes,
        scanned, outside, read: scanned - outside, refused: refusedHere,
        ...(describe.coverage === 'typed-scan' ? { idTypes } : {}), labels: format.labels(domain) };
      timings[domain] = { seconds: (performance.now() - began) / 1000, read: scanned - outside };
    }
  } finally {
    await refusedFile.close();
  }
  const manifest = { format: format.FORMAT, version: format.VERSION, tenant, compression: 'zstd', window,
    exportedAt: new Date().toISOString(), source: describe, domains, refused: { file: 'refused.jsonl', count: refusedCount } };
  format.validate(manifest);
  fs.writeFileSync(path.join(out, 'MANIFEST.json'), JSON.stringify(manifest, null, 1) + '\n', { mode: 0o600 });
  await format.writeSums(out, [...Object.values(domains).map(d => d.file), 'refused.jsonl']);
  return { manifest, timings };
}

module.exports = { writeArchive, instant };
