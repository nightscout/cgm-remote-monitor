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
const { validateCatalogue } = require('../migrations/catalogue');
const { assertRelationInventory } = require('../storage/postgres-relation-inventory');
const artifacts = require('./artifact');
const resendOrder = require('./resend-order');
const leanClinical = require('./lean-clinical');
const maintenance = require('./maintenance-window');
const catalogue = require('./clinical-catalogue');
const HISTORY = new Set(catalogue.HISTORY);
const CLINICAL = new Set(catalogue.CLINICAL);
const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const LIMIT = 8640000000000000;
const expression = value => typeof value === 'string' ? value.replace(/::text|\s|[()]/g, '') : '';
const BINDING = expression("tenant_id=NULLIF(current_setting('app.current_tenant_id',true),'')::uuid");
const { refuse } = artifacts;
const qualified = (namespace, table) => '"' + namespace + '"."' + table + '"';
function namespaceOf (namespaces, kind) {
  const value = namespaces?.[kind];
  if (!NAME.test(value || '') || value === 'public' || value.startsWith('pg_') || value === 'information_schema') throw refuse('LIFECYCLE_LOGICAL_NAMESPACE_INVALID', kind);
  return value;
}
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

function assertCapturedFloor (artifact, clockFiles, liveFloor) {
  const described = artifact.manifest.catalogues.find(entry => entry.kind === 'clock');
  const rows = artifact.tables[artifacts.tableKey('clock', 'tenant_write_clock')];
  if (!described || !described.ledger.length || described.ledger.some((m, i) => clockFiles[i]?.name !== m.name || clockFiles[i]?.checksum !== m.checksum) ||
      !Array.isArray(rows) || rows.length !== 1 || typeof rows[0].last_stamp !== 'string' || !/^(0|[1-9][0-9]*)$/.test(rows[0].last_stamp)) throw refuse('LIFECYCLE_LOGICAL_ARTIFACT_FLOOR_INVALID');
  const floor = stamp(Number(rows[0].last_stamp));
  if (floor > liveFloor) throw refuse('LIFECYCLE_LOGICAL_ARTIFACT_FLOOR_AHEAD');
}

function assertCapturedMetadata (rows, liveFloor) {
  for (const row of rows) if (row.doc.srvModified !== undefined && stamp(row.doc.srvModified) > liveFloor) throw refuse('LIFECYCLE_LOGICAL_ARTIFACT_METADATA_AHEAD');
}

// Pure planning preserves public identities and known relative insertion order.
// held: identities whose captured document was refused (declared-types-trusted).
// Their live rows stay as they are; the refusal is reported, not applied.
function planRows ({ kind, current, desired, ordered = false, receipt = false, keyed = false, held = new Set() }) {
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
    // A retained identity keeps its first receipt, including an unknown
    // historical receipt. A recreated identity inherits the captured value.
    const storage = receipt ? { received_ms: (previous || row).received_ms ?? null } : {};
    if (keyed) storage.key_exempt = row.key_exempt;
    return { ...storage, ...((unchanged ? previous : row).rawDoc ? { rawDoc: (unchanged ? previous : row).rawDoc } : {}), id_kind: row.id_kind, doc, action: unchanged ? 'unchanged' : previous ? 'replaced' : 'created', previous: previous?.doc || null };
  });
  for (const [key, previous] of live.typed) {
    const kept = held.has(key);
    if (old.typed.has(key) || (!kept && !HISTORY.has(kind))) continue;
    rows.push({ ...(keyed ? { key_exempt: previous.key_exempt } : {}), ...(receipt ? { received_ms: previous.received_ms ?? null } : {}), ...(previous.rawDoc ? { rawDoc: previous.rawDoc } : {}), id_kind: previous.id_kind,
      doc: kept ? clone(previous.doc) : { ...clone(previous.doc), isValid: false }, action: kept ? 'unchanged' : 'deleted', previous: previous.doc });
  }
  return { kind, rows, removed: kind === 'activity' ? current.filter(row => !old.typed.has(identity(row).key)).length : 0 };
}

async function restore (connection, artifact, { tenant, namespaces, maintenanceClaim, catalogues, onRow, onCommitted, retention } = {}) {
  artifacts.validateArtifact(artifact);
  if (artifact.manifest.tenant !== tenant) throw refuse('LIFECYCLE_TENANT_MISMATCH');
  if (!maintenanceClaim) throw refuse('LIFECYCLE_MAINTENANCE_REQUIRED');
  if (!Array.isArray(catalogues) || !catalogues.some(entry => entry.kind === 'clock') || !catalogues.some(entry => CLINICAL.has(entry.kind))) throw refuse('LIFECYCLE_LOGICAL_CATALOGUE_REQUIRED');
  if (onCommitted !== undefined && typeof onCommitted !== 'function') throw refuse('LIFECYCLE_LOGICAL_CALLBACK_INVALID');
  // Post-deletion key retention gate (key-retention.js); never optional.
  if (!retention || typeof retention.admit !== 'function' || typeof retention.mark !== 'function') throw refuse('LIFECYCLE_RETENTION_REQUIRED');
  const claim = { connection, tenant, artifactDigest: artifact.digest };
  return scope.withTenant(tenant, () => connection.transaction(async () => {
    await maintenance.assertHeld(maintenanceClaim, claim);
    if (typeof connection.afterCommit !== 'function') throw refuse('LIFECYCLE_LOGICAL_COMMIT_HOOK_REQUIRED');
    await leanClinical.verifyKeys(connection, catalogues, namespaces);
    const clockNamespace = namespaceOf(namespaces, 'clock');
    const clockEntry = catalogues.find(entry => entry.kind === 'clock');
    if (clockEntry.tables.join(',') !== 'tenant_write_clock') throw refuse('LIFECYCLE_LOGICAL_CLOCK_SCHEMA_UNSUPPORTED');
    const clockFiles = validateCatalogue(clockEntry.candidate);
    const clockLedger = (await connection.query('SELECT name,checksum FROM ' + qualified(clockNamespace, 'schema_migrations') + ' ORDER BY name COLLATE "C"')).rows;
    if (!artifacts.ledgerEqual(clockLedger, clockFiles)) throw refuse('LIFECYCLE_LOGICAL_SCHEMA_NOT_CURRENT', 'clock');
    await assertRelationInventory(connection, { namespace: clockNamespace, tables: clockEntry.tables,
      fail: (reason, name) => refuse('LIFECYCLE_LOGICAL_RELATION_' + reason, name) });
    const clockColumns = (await connection.query('SELECT /* logical-restore-clock-shape */ a.attname AS name,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull AS required,a.attidentity,a.attgenerated FROM pg_attribute a WHERE a.attrelid=to_regclass($1) AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum', [qualified(clockNamespace, 'tenant_write_clock')])).rows;
    if (!isDeepStrictEqual(clockColumns, [
      { name: 'tenant_id', type: 'uuid', required: true, attidentity: '', attgenerated: '' },
      { name: 'last_stamp', type: 'bigint', required: true, attidentity: '', attgenerated: '' },
      { name: 'last_delete_stamp', type: 'bigint', required: true, attidentity: '', attgenerated: '' }
    ])) throw refuse('LIFECYCLE_LOGICAL_CLOCK_SCHEMA_UNSUPPORTED');
    const clockSecurity = (await connection.query(`SELECT /* logical-restore-clock-security */
      c.relkind='r' AND NOT c.relispartition AND c.relrowsecurity AND c.relforcerowsecurity AS secured,
      pg_has_role(current_user,c.relowner,'MEMBER') AS owns,
      (SELECT rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication FROM pg_roles WHERE rolname=current_user) OR has_schema_privilege(c.relnamespace,'CREATE') AS elevated,
      (SELECT jsonb_agg(jsonb_build_object('command',polcmd,'permissive',polpermissive,'roles',polroles::text[],
        'using',pg_get_expr(polqual,polrelid),'check',pg_get_expr(polwithcheck,polrelid),
        'applies',${require('../storage/tenant-policy-contract').applies('pg_policy')})) FROM pg_policy WHERE polrelid=c.oid) AS policies,
      has_table_privilege(c.oid,'SELECT') AND has_column_privilege(c.oid,'last_stamp','UPDATE') AS serves,
      has_table_privilege(c.oid,'INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege(c.oid,'INSERT,REFERENCES') OR has_column_privilege(c.oid,'tenant_id','UPDATE') AS extra,
      EXISTS(SELECT 1 FROM pg_inherits WHERE inhrelid=c.oid OR inhparent=c.oid) OR EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid=c.oid AND NOT tgisinternal) AS augmented
      FROM pg_class c WHERE c.oid=to_regclass($1)`, [qualified(clockNamespace, 'tenant_write_clock')])).rows[0];
    const policies = clockSecurity?.policies;
    if (!clockSecurity?.secured || clockSecurity.owns || clockSecurity.elevated || !clockSecurity.serves || clockSecurity.extra || clockSecurity.augmented ||
        !require('../storage/tenant-policy-contract').valid(policies, BINDING, expression)) throw refuse('LIFECYCLE_LOGICAL_CLOCK_SCHEMA_UNSUPPORTED');
    const locked = await connection.query('SELECT /* logical-restore-live-clock */ last_stamp FROM ' + qualified(clockNamespace, 'tenant_write_clock') + ' WHERE tenant_id=$1 FOR UPDATE', [tenant]);
    if (locked.rows.length !== 1 || typeof locked.rows[0].last_stamp !== 'string' || !/^(0|[1-9][0-9]*)$/.test(locked.rows[0].last_stamp)) throw refuse('LIFECYCLE_LOGICAL_LIVE_FLOOR_REQUIRED');
    const liveFloor = stamp(Number(locked.rows[0].last_stamp));
    assertCapturedFloor(artifact, clockFiles, liveFloor);
    const refused = [];
    let invalidHistory = false;
    const work = [], described = new Map(artifact.manifest.catalogues.map(entry => [entry.kind, entry]));
    for (const entry of catalogues.filter(item => CLINICAL.has(item.kind))) {
      const namespace = namespaceOf(namespaces, entry.kind), old = described.get(entry.kind);
      const files = validateCatalogue(entry.candidate);
      if (!old || !old.ledger.length || old.ledger.some((m, i) => files[i]?.name !== m.name || files[i]?.checksum !== m.checksum)) throw refuse('LIFECYCLE_LOGICAL_ARTIFACT_SCHEMA_UNSUPPORTED', entry.kind);
      const ledger = (await connection.query('SELECT name,checksum FROM ' + qualified(namespace, 'schema_migrations') + ' ORDER BY name COLLATE "C"')).rows;
      if (!artifacts.ledgerEqual(ledger, files)) throw refuse('LIFECYCLE_LOGICAL_SCHEMA_NOT_CURRENT', entry.kind);
      const sealedDeviceStatus = require('../storage/devicestatus-sealing').selected(entry.candidate);
      const lean = leanClinical.binding(entry.candidate, entry.kind, namespace, namespaces.storageKeys);
      await assertRelationInventory(connection, { namespace, tables: entry.tables, leanDomain: lean?.domain, sealedDeviceStatus, infrastructure: entry.infrastructure, fail: (reason, name) => refuse('LIFECYCLE_LOGICAL_RELATION_' + reason, name) });
      const ordered = resendOrder.ranked(entry.candidate, entry.kind);
      if (resendOrder.selected(entry.candidate, entry.kind)) await require('../storage/postgres-clinical-readiness').metadata(connection,
        { namespace, domain: entry.kind, mode: 'restore', storageKeysNamespace: namespaces.storageKeys, catalogue: entry.candidate });
      const keyed = ordered && !lean && entry.kind === 'treatments';
      // Lean rows and device status keep no receipt time (unjustified-storage-columns-dropped).
      const receipt = !lean && files.some(m => m.name === '0104_' + entry.kind + '_clinical_time');
      // Sealed days become hot rows inside this transaction, so the current
      // rows, the rebuild and its oracle see the tenant's whole device status;
      // the seal job folds the old days again afterwards.
      if (sealedDeviceStatus) await require('../storage/devicestatus-days').create({ connection, namespace, transactional: true }).thawAll();
      const storage = [...(receipt ? ['received_ms'] : []), ...(keyed ? ['key_exempt'] : [])];
      const storageColumns = storage.map(name => ',' + name).join('');
      const current = (await connection.query('SELECT /* logical-restore-current */ tenant_id,id_kind,doc' + (lean ? ',doc::text AS "rawDoc"' : '') + storageColumns + ' FROM ' + qualified(namespace, entry.kind) + ' WHERE tenant_id=$1' + (ordered ? ' ORDER BY resend_order' : ''), [tenant])).rows;
      for (const row of current) {
        if (row.tenant_id !== tenant) throw refuse('LIFECYCLE_LOGICAL_ROW_TENANT_MISMATCH');
        if (HISTORY.has(entry.kind) && row.doc.srvModified !== undefined && stamp(row.doc.srvModified) > liveFloor) throw refuse('LIFECYCLE_LOGICAL_LIVE_FLOOR_BEHIND');
      }
      const captured = artifact.tables[artifacts.tableKey(entry.kind, entry.kind)];
      if (!Array.isArray(captured)) throw refuse('LIFECYCLE_LOGICAL_ARTIFACT_INCOMPLETE', entry.kind);
      const rawDocuments = lean && leanClinical.capturedDocuments(artifact, entry.kind);
      const held = new Set();
      // Validate and apply the captured rank over every captured row, refused ones included.
      const desired = (ordered ? resendOrder.byRank(captured.map((row, index) => ({ row, index })), item => item.row.resend_order)
        : captured.map((row, index) => ({ row, index }))).map(({ row, index }) => {
        const rawDoc = rawDocuments?.get(leanClinical.identity(row.id_kind, row.doc._id));
        const doc = rawDoc ? JSON.parse(rawDoc) : { ...row.doc };
        const problems = clinicalFields.normalize(doc, entry.kind, { transfer: true });
        if (HISTORY.has(entry.kind) && Object.hasOwn(doc, 'srvModified')) {
          const historicalStamp = { srvModified: doc.srvModified };
          const stampProblems = clinicalFields.normalize(historicalStamp, entry.kind, { transfer: true });
          const value = historicalStamp.srvModified;
          if (stampProblems.length || value < 0 || value >= LIMIT) {
            invalidHistory = true;
            if (!stampProblems.length) problems.push({
              field: 'srvModified', rule: 'clinical-field', message: 'srvModified is outside the history clock range'
            });
          }
        }
        if (problems.length) {
          refused.push({ collection: entry.kind, index, problems });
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
      if (HISTORY.has(entry.kind)) assertCapturedMetadata(desired, liveFloor);
      work.push({ ...planRows({ kind: entry.kind, current, desired, receipt, keyed, held }), namespace, lean, ordered, storage, storageColumns });
    }
    if (invalidHistory) {
      const error = refuse('LIFECYCLE_LOGICAL_HISTORY_INVALID');
      error.documents = refused;
      throw error;
    }
    const summary = { tenant, mode: 'logical-history-reconciliation', liveFloorBefore: liveFloor, liveFloorAfter: liveFloor,
      created: 0, replaced: 0, deleted: 0, unchanged: 0, legacyActivityRemoved: 0, tables: work.length,
      preservedKinds: catalogues.filter(entry => !CLINICAL.has(entry.kind)).map(entry => entry.kind),
      historyScope: 'current-live-and-artifact-identities', historicalPurgesAbsentFromBoth: 'outside-retained-history-scope',
      refused };
    const restorable = await retention.admit(connection);
    const stamped = clock(connection, clockNamespace);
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
        if (table.lean) await leanClinical.erase(connection, table.lean);
        else await connection.query('DELETE /* logical-restore-rebuild */ FROM ' + qualified(table.namespace, table.kind) + ' WHERE tenant_id=$1', [tenant]);
        for (const row of table.rows) {
          const values = [tenant, row.id_kind, JSON.stringify(row.doc), ...table.storage.map(name => row[name])];
          const params = table.storage.map((_, i) => ',$' + (i + 4)).join('');
          const result = table.lean ? await leanClinical.insert(connection, table.lean, row, row.rawDoc) : await connection.query('INSERT /* logical-restore-row */ INTO ' + qualified(table.namespace, table.kind) +
            ' (tenant_id,id_kind,doc' + table.storageColumns + ') VALUES($1,$2,$3::jsonb' + params + ')', values);
          if (result.rowCount !== 1) throw refuse('LIFECYCLE_LOGICAL_WRITE_COUNT');
          if (onRow) await onRow({ kind: table.kind, written: ++written, action: row.action });
        }
        const actual = (await connection.query('SELECT /* logical-restore-oracle */ tenant_id,id_kind,doc' + table.storageColumns + ' FROM ' + qualified(table.namespace, table.kind) + ' WHERE tenant_id=$1' + (table.ordered ? ' ORDER BY resend_order' : ''), [tenant])).rows;
        const view = rows => rows.map(row => [row.id_kind, row.doc, ...table.storage.map(name => row[name])]);
        if (table.ordered ? !isDeepStrictEqual(view(actual), view(table.rows)) : artifacts.digestRows(view(actual)) !== artifacts.digestRows(view(table.rows))) throw refuse('LIFECYCLE_LOGICAL_ORACLE_MISMATCH', table.kind);
      }
    });
    await retention.mark(connection, restorable);
    await maintenance.assertHeld(maintenanceClaim, claim);
    const frozen = Object.freeze({ ...summary, preservedKinds: Object.freeze(summary.preservedKinds), refused: Object.freeze(refused) });
    if (onCommitted) connection.afterCommit(() => onCommitted(frozen));
    return frozen;
  }));
}

module.exports = { restore, planRows };
