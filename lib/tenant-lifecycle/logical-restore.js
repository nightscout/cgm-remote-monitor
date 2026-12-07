'use strict';

// Same-ID clinical reconciliation, not raw backup import. Current authority,
// credentials, secrets, checkpoints and the live clock remain authoritative.
// Coverage is the union of currently retained and captured identities. Historical
// purges absent from both sources retain the existing history-retention limit.
// Activity has no v3 history protocol: replace its v1 snapshot and rely on the
// maintenance controller's actual cohort invalidation after the data commit.
const { isDeepStrictEqual } = require('node:util');
const clinicalFields = require('../server/clinical-fields');
const scope = require('../storage/tenant-scope');
const clock = require('../storage/postgres-write-clock');
const dates = require('../server/srv-dates');
const codec = require('../storage/postgres-identity');
const normalize = require('../api3/storage/mongoCollection/utils').normalizeDoc;
const { SCHEMA } = require('../migrations/postgres-check');
const artifacts = require('./artifact');
const resendOrder = require('./resend-order');
const leanClinical = require('./lean-clinical');
const maintenance = require('./maintenance-window');
const catalogue = require('./clinical-catalogue');
const HISTORY = new Set(catalogue.HISTORY);
const CLINICAL = new Set(catalogue.CLINICAL);
const LIMIT = 8640000000000000;
const { refuse } = artifacts;
const qualified = table => SCHEMA + '.' + table;
// Entries and treatments are read as documents through the lean projection.
const source = kind => leanClinical.selected(kind) ? leanClinical.relation(kind) : qualified(kind);
function stamp (value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value >= LIMIT) throw refuse('LIFECYCLE_LOGICAL_HISTORY_INVALID');
  return value;
}
function identity (row) {
  const doc = codec.decodeDocument(row), shown = { ...doc }; normalize(shown);
  if (typeof shown.identifier !== 'string' || !shown.identifier.length) throw refuse('LIFECYCLE_LOGICAL_IDENTITY_INVALID');
  return { key: row.id_kind + ':' + row.doc._id, publicId: shown.identifier };
}
function indexed (rows) {
  const typed = new Map(), publicIds = new Map();
  for (const row of rows) {
    const id = identity(row);
    if (typed.has(id.key) || publicIds.has(id.publicId)) throw refuse('LIFECYCLE_LOGICAL_IDENTITY_AMBIGUOUS');
    typed.set(id.key, row); publicIds.set(id.publicId, id.key);
  }
  return { typed, publicIds };
}
function clinical (doc) {
  const copy = { ...doc };
  for (const field of ['_id', 'identifier', 'srvModified', 'srvCreated', 'modifiedBy']) delete copy[field];
  return copy;
}
function clone (value) { return structuredClone(value); }

function assertCapturedFloor (artifact, liveFloor) {
  const rows = artifact.tables.tenant_write_clock;
  if (!Array.isArray(rows) || rows.length !== 1 || typeof rows[0].last_stamp !== 'string' || !/^(0|[1-9][0-9]*)$/.test(rows[0].last_stamp)) throw refuse('LIFECYCLE_LOGICAL_ARTIFACT_FLOOR_INVALID');
  const floor = stamp(Number(rows[0].last_stamp));
  if (floor > liveFloor) throw refuse('LIFECYCLE_LOGICAL_ARTIFACT_FLOOR_AHEAD');
}

function assertCapturedMetadata (rows, liveFloor) {
  for (const row of rows) if (row.doc.srvModified !== undefined && stamp(row.doc.srvModified) > liveFloor) throw refuse('LIFECYCLE_LOGICAL_ARTIFACT_METADATA_AHEAD');
}

// Pure planning preserves public identities and known relative insertion order.
// held: identities whose captured document was refused (declared-types-trusted).
// Their live rows stay as they are; the refusal is reported, not applied.
function planRows ({ kind, current, desired, ordered = false, held = new Set() }) {
  if (!CLINICAL.has(kind)) throw refuse('LIFECYCLE_LOGICAL_DOMAIN_UNSUPPORTED', kind);
  const live = indexed(current), old = indexed(desired);
  for (const [publicId, key] of old.publicIds) {
    if (live.publicIds.has(publicId) && live.publicIds.get(publicId) !== key) throw refuse('LIFECYCLE_LOGICAL_IDENTITY_REASSIGNED', kind);
  }
  const sorted = ordered ? resendOrder.byRank(desired, row => row.resend_order) : desired;
  const rows = sorted.map(row => {
    const id = identity(row), previous = live.typed.get(id.key);
    if (previous && identity(previous).publicId !== id.publicId) throw refuse('LIFECYCLE_LOGICAL_IDENTITY_REASSIGNED', kind);
    const unchanged = previous && !row.exactChange && (kind === 'activity' ? isDeepStrictEqual(previous.doc, row.doc) : isDeepStrictEqual(clinical(previous.doc), clinical(row.doc)));
    const doc = clone(unchanged ? previous.doc : row.doc);
    if (previous?.doc.identifier) doc.identifier = previous.doc.identifier;
    return { ...((unchanged ? previous : row).rawDoc ? { rawDoc: (unchanged ? previous : row).rawDoc } : {}), id_kind: row.id_kind, doc, action: unchanged ? 'unchanged' : previous ? 'replaced' : 'created', previous: previous?.doc || null };
  });
  for (const [key, previous] of live.typed) {
    const kept = held.has(key);
    if (old.typed.has(key) || (!kept && !HISTORY.has(kind))) continue;
    rows.push({ ...(previous.rawDoc ? { rawDoc: previous.rawDoc } : {}), id_kind: previous.id_kind,
      doc: kept ? clone(previous.doc) : { ...clone(previous.doc), isValid: false }, action: kept ? 'unchanged' : 'deleted', previous: previous.doc });
  }
  return { kind, rows, removed: kind === 'activity' ? current.filter(row => !old.typed.has(identity(row).key)).length : 0 };
}

async function restore (connection, artifact, { tenant, maintenanceClaim, tables, onRow, onCommitted, retention } = {}) {
  artifacts.validateArtifact(artifact);
  if (artifact.manifest.tenant !== tenant) throw refuse('LIFECYCLE_TENANT_MISMATCH');
  if (!maintenanceClaim) throw refuse('LIFECYCLE_MAINTENANCE_REQUIRED');
  if (!Array.isArray(tables)) throw refuse('LIFECYCLE_LOGICAL_CATALOGUE_REQUIRED');
  if (onCommitted !== undefined && typeof onCommitted !== 'function') throw refuse('LIFECYCLE_LOGICAL_CALLBACK_INVALID');
  // Post-deletion key retention gate (key-retention.js); never optional.
  if (!retention || typeof retention.admit !== 'function' || typeof retention.mark !== 'function') throw refuse('LIFECYCLE_RETENTION_REQUIRED');
  const claim = { connection, tenant, artifactDigest: artifact.digest };
  return scope.withTenant(tenant, () => connection.transaction(async () => {
    await maintenance.assertHeld(maintenanceClaim, claim);
    if (typeof connection.afterCommit !== 'function') throw refuse('LIFECYCLE_LOGICAL_COMMIT_HOOK_REQUIRED');
    // The artifact's ledger is a prefix of this database's: a later schema restores an earlier capture.
    const ledger = (await connection.query('SELECT name,checksum FROM ' + qualified('schema_migrations') + ' ORDER BY name COLLATE "C"')).rows;
    const old = artifact.manifest.ledger;
    if (!old.length || old.some((m, i) => ledger[i]?.name !== m.name || ledger[i]?.checksum !== m.checksum)) throw refuse('LIFECYCLE_LOGICAL_ARTIFACT_SCHEMA_UNSUPPORTED');
    const locked = await connection.query('SELECT /* logical-restore-live-clock */ last_stamp FROM ' + qualified('tenant_write_clock') + ' WHERE tenant_id=$1 FOR UPDATE', [tenant]);
    if (locked.rows.length !== 1 || typeof locked.rows[0].last_stamp !== 'string' || !/^(0|[1-9][0-9]*)$/.test(locked.rows[0].last_stamp)) throw refuse('LIFECYCLE_LOGICAL_LIVE_FLOOR_REQUIRED');
    const liveFloor = stamp(Number(locked.rows[0].last_stamp));
    assertCapturedFloor(artifact, liveFloor);
    const refused = [];
    let invalidHistory = false;
    const work = [];
    for (const kind of tables.filter(table => CLINICAL.has(table))) {
      const lean = leanClinical.selected(kind), ordered = resendOrder.ranked(kind);
      // Sealed days become hot rows inside this transaction, so the current
      // rows, the rebuild and its oracle see the tenant's whole device status;
      // the seal job folds the old days again afterwards.
      if (kind === 'devicestatus') await require('../storage/devicestatus-days').create({ connection, transactional: true }).thawAll();
      const current = (await connection.query('SELECT /* logical-restore-current */ tenant_id,id_kind,doc' + (lean ? ',doc::text AS "rawDoc"' : '') + ' FROM ' + source(kind) + ' WHERE tenant_id=$1' + (ordered ? ' ORDER BY resend_order' : ''), [tenant])).rows;
      for (const row of current) {
        if (row.tenant_id !== tenant) throw refuse('LIFECYCLE_LOGICAL_ROW_TENANT_MISMATCH');
        if (HISTORY.has(kind) && row.doc.srvModified !== undefined && stamp(row.doc.srvModified) > liveFloor) throw refuse('LIFECYCLE_LOGICAL_LIVE_FLOOR_BEHIND');
      }
      const captured = artifact.tables[kind];
      if (!Array.isArray(captured)) throw refuse('LIFECYCLE_LOGICAL_ARTIFACT_INCOMPLETE', kind);
      const rawDocuments = lean ? leanClinical.capturedDocuments(artifact, kind) : null;
      const held = new Set();
      // Validate and apply the captured rank over every captured row, refused ones included.
      const desired = (ordered ? resendOrder.byRank(captured.map((row, index) => ({ row, index })), item => item.row.resend_order)
        : captured.map((row, index) => ({ row, index }))).map(({ row, index }) => {
        const rawDoc = rawDocuments?.get(leanClinical.identity(row.id_kind, row.doc._id));
        const doc = rawDoc ? JSON.parse(rawDoc) : { ...row.doc };
        const problems = clinicalFields.normalize(doc, kind, { transfer: true });
        if (HISTORY.has(kind) && Object.hasOwn(doc, 'srvModified')) {
          const historicalStamp = { srvModified: doc.srvModified };
          const stampProblems = clinicalFields.normalize(historicalStamp, kind, { transfer: true });
          const value = historicalStamp.srvModified;
          if (stampProblems.length || value < 0 || value >= LIMIT) {
            invalidHistory = true;
            if (!stampProblems.length) problems.push({
              field: 'srvModified', rule: 'clinical-field', message: 'srvModified is outside the history clock range'
            });
          }
        }
        if (problems.length) {
          refused.push({ collection: kind, index, problems });
          held.add(row.id_kind + ':' + row.doc._id);
          return null;
        }
        return { ...row, doc, ...(rawDoc ? { rawDoc } : {}) };
      }).filter(Boolean);
      if (invalidHistory) continue;
      if (lean) {
        // Compare original JSONB values even when the JS parser rounds both
        // decimal numbers to the same value. History must advance on a change.
        const live = new Map(current.map(row => [identity(row).key, row]));
        for (const row of desired) {
          const previous = live.get(identity(row).key);
          if (!row.rawDoc || !previous || !isDeepStrictEqual(clinical(previous.doc), clinical(row.doc))) continue;
          const meta = ['_id', 'identifier', 'srvModified', 'srvCreated', 'modifiedBy'];
          const { rows } = await connection.query(`SELECT ($1::jsonb - $3::text[]) IS DISTINCT FROM
            ((($2::jsonb - $4::text[]) || $5::jsonb) - $3::text[]) AS changed`,
            [previous.rawDoc, row.rawDoc, meta, ...leanClinical.edits(row.rawDoc, row.doc)]);
          row.exactChange = rows[0].changed;
        }
      }
      if (HISTORY.has(kind)) assertCapturedMetadata(desired, liveFloor);
      work.push({ ...planRows({ kind, current, desired, held }), lean, ordered });
    }
    if (invalidHistory) {
      const error = refuse('LIFECYCLE_LOGICAL_HISTORY_INVALID');
      error.documents = refused;
      throw error;
    }
    const summary = { tenant, mode: 'logical-history-reconciliation', liveFloorBefore: liveFloor, liveFloorAfter: liveFloor,
      created: 0, replaced: 0, deleted: 0, unchanged: 0, legacyActivityRemoved: 0, tables: work.length,
      preserved: tables.filter(table => !CLINICAL.has(table)),
      historyScope: 'current-live-and-artifact-identities', historicalPurgesAbsentFromBoth: 'outside-retained-history-scope',
      refused };
    const restorable = await retention.admit(connection);
    const stamped = clock(connection);
    await stamped.transaction(async () => {
      // Plan all public changes before removing any current clinical row.
      for (const table of work) for (const row of table.rows) {
        summary[row.action]++;
        if (HISTORY.has(table.kind) && row.action !== 'unchanged') {
          const next = dates.next(); row.doc.srvModified = next;
          if (row.action === 'created') row.doc.srvCreated = next;
          else if (row.action === 'replaced') row.doc.srvCreated = row.previous.srvCreated || next;
          summary.liveFloorAfter = next;
        }
      }
      let written = 0;
      for (const table of work) {
        summary.legacyActivityRemoved += table.removed;
        if (table.lean) await leanClinical.erase(connection, table.kind);
        else await connection.query('DELETE /* logical-restore-rebuild */ FROM ' + qualified(table.kind) + ' WHERE tenant_id=$1', [tenant]);
        for (const row of table.rows) {
          const values = [tenant, row.id_kind, JSON.stringify(row.doc)];
          const result = table.lean ? await leanClinical.insert(connection, table.kind, row, row.rawDoc) : await connection.query('INSERT /* logical-restore-row */ INTO ' + qualified(table.kind) +
            ' (tenant_id,id_kind,doc) VALUES($1,$2,$3::jsonb)', values);
          if (result.rowCount !== 1) throw refuse('LIFECYCLE_LOGICAL_WRITE_COUNT');
          if (onRow) await onRow({ kind: table.kind, written: ++written, action: row.action });
        }
        const actual = (await connection.query('SELECT /* logical-restore-oracle */ tenant_id,id_kind,doc FROM ' + source(table.kind) + ' WHERE tenant_id=$1' + (table.ordered ? ' ORDER BY resend_order' : ''), [tenant])).rows;
        const view = rows => rows.map(row => [row.id_kind, row.doc]);
        if (table.ordered ? !isDeepStrictEqual(view(actual), view(table.rows)) : artifacts.digestRows(view(actual)) !== artifacts.digestRows(view(table.rows))) throw refuse('LIFECYCLE_LOGICAL_ORACLE_MISMATCH', table.kind);
      }
    });
    await retention.mark(connection, restorable);
    await maintenance.assertHeld(maintenanceClaim, claim);
    const frozen = Object.freeze({ ...summary, preserved: Object.freeze(summary.preserved), refused: Object.freeze(refused) });
    if (onCommitted) connection.afterCommit(() => onCommitted(frozen));
    return frozen;
  }));
}

module.exports = { restore, planRows };
