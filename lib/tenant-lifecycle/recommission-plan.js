'use strict';

// Pure reconstruction input, not database/current-authority admission. The
// caller verifies the complete table list, current profile and retained
// request under its real maintenance claim before writing any returned row.
const { createPublicKey } = require('node:crypto');
const artifacts = require('./artifact');
const resendOrder = require('./resend-order');
const clinical = require('./clinical-catalogue').CLINICAL;
const logical = require('./logical-restore');
const derivedSigning = require('../secrets/derived-signing');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAME = /^[A-Za-z0-9_-]{1,128}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const INT8 = 9223372036854775807n;
const HISTORY_LIMIT = 8640000000000000n;
const INT4 = 2147483647;
const rules = new Map();
const add = (tables, disposition) => tables.forEach(table => rules.set(table, disposition));
add(clinical, 'clinical');
add(['tenant_write_clock'], 'clock');
add(['tenant_authorization_config', 'tenant_authorization_roles', 'tenant_authorization_subjects',
  'tenant_authorization_subject_roles', 'tenant_subject_admin_audit'], 'copy');
add(['tenant_owner_policy', 'tenant_owner_actors'], 'current');
add(['tenant_operator_policy'], 'current');
add(['tenant_owner_configuration_authority'], 'current');
add(['tenant_settings', 'tenant_settings_history', 'tenant_connector_sources'], 'copy');
add(['secret_records', 'secret_audit'], 'copy');
add(['legacy_credential_config'], 'root');
add(['legacy_credential_subjects'], 'subject');
add(['legacy_data_keys'], 'signer');
add(['access_tenants'], 'current');
add(['access_keys'], 'current');
add(['access_credentials'], 'credential');
add(['access_sessions', 'management_session_requests'], 'reset');
add(['human_identities'], 'identity');
add(['human_sessions', 'human_access_tokens'], 'reset');
add(['human_logout_events'], 'copy');
add(['tenant_consumer_checkpoint'], 'reset');
add(['tenant_alarm_suppression'], 'copy');
// Outstanding and accepted transports belong to the live queue across generations.
add(['tenant_notification_heads', 'tenant_notification_requests'], 'current');
add(['tenant_notification_state'], 'reset');

const fail = (code, detail) => { throw artifacts.refuse('LIFECYCLE_RECOMMISSION_' + code, detail); };
function own (value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return value;
  if (Array.isArray(value)) return value.map(own);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, own(item)]));
  }
  fail('ROW_INVALID');
}
function freeze (value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
function decimal (value, code = 'CLOCK_INVALID') {
  if (typeof value !== 'string' || !DECIMAL.test(value) || BigInt(value) > INT8) fail(code);
  return BigInt(value);
}
function epoch (value) {
  if (!Number.isInteger(value) || value < 1 || value >= INT4) fail('EPOCH_INVALID');
  return value + 1;
}
function clockFloor (tables) {
  const rows = tables.tenant_write_clock;
  if (!Array.isArray(rows) || rows.length !== 1) fail('CLOCK_REQUIRED');
  const stamp = decimal(rows[0].last_stamp), deleted = decimal(rows[0].last_delete_stamp);
  if (stamp >= HISTORY_LIMIT || deleted > stamp) fail('CLOCK_INVALID');
  return { last_stamp: stamp.toString(), last_delete_stamp: deleted.toString() };
}
function keyBytes (value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) fail('KEY_INVALID');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) fail('KEY_INVALID');
  return bytes;
}
// Recommission retires every captured data signing row and adds one at the
// next version (kid data-<n>), whose public key is the deployment's derivation
// (decision deployment-signing-secret): tokens issued before recommission stop
// verifying. Captured rows hold public keys only.
function signingRows (rows, tenant, signing) {
  if (!Array.isArray(rows) || !rows.length) fail('KEY_REQUIRED');
  if (typeof signing?.key !== 'function') fail('KEY_REQUIRED');
  const seen = new Set();
  let signer, latest = 0;
  for (const row of rows) {
    if (typeof row.kid !== 'string' || !NAME.test(row.kid) || seen.has(row.kid) || typeof row.active !== 'boolean' || typeof row.signing !== 'boolean' ||
        Object.hasOwn(row, 'private_key')) fail('KEY_INVALID');
    seen.add(row.kid);
    try {
      const publicKey = createPublicKey({ key: keyBytes(row.public_key), format: 'der', type: 'spki' });
      if (publicKey.asymmetricKeyType !== 'ed25519') fail('KEY_INVALID');
    } catch { fail('KEY_INVALID'); }
    const parsed = derivedSigning.parseKid(row.kid);
    if (parsed?.purpose === 'data') latest = Math.max(latest, parsed.version);
    if (row.signing) {
      if (signer || !row.active) fail('KEY_INVALID');
      signer = row;
    }
  }
  if (!signer) fail('KEY_REQUIRED');
  const fresh = signing.key(tenant, 'data', latest + 1);
  if (seen.has(fresh.kid)) fail('KEY_INVALID');
  return [...rows.map(row => ({ ...row, active: false, signing: false })),
    { ...signer, tenant_id: tenant, kid: fresh.kid, public_key: fresh.spki, active: true, signing: true }];
}

function plan (artifact, { tenant, artifactDigest, signing } = {}) {
  artifacts.validateArtifact(artifact);
  if (!UUID.test(tenant || '') || artifact.manifest.tenant !== tenant) fail('TENANT_MISMATCH');
  if (typeof artifactDigest !== 'string' || artifact.digest !== artifactDigest) fail('ARTIFACT_MISMATCH');
  const tables = {}, reset = [], current = [], dispositions = new Map();
  for (const table of artifact.manifest.tables) {
    const key = table.table, disposition = rules.get(key);
    if (!disposition) fail('TABLE_UNSUPPORTED', key);
    dispositions.set(key, disposition);
    tables[key] = own(artifact.tables[key]);
  }
  const floors = { clock: clockFloor(tables) };
  const roots = tables.legacy_credential_config;
  if (!Array.isArray(roots) || roots.length !== 1) fail('CREDENTIAL_REQUIRED');
  // Require the captured signer even when an omitted table was rehashed into
  // an otherwise self-consistent artifact. The complete table list remains caller-owned.
  const freshKeys = signingRows(tables.legacy_data_keys, tenant, signing);
  const management = new Set((tables.management_session_requests || []).map(row => row.credential_id));
  for (const [key, disposition] of dispositions) {
    const kind = key, rows = tables[key];
    if (disposition === 'reset' || disposition === 'current') {
      (disposition === 'reset' ? reset : current).push(key); delete tables[key];
    } else if (disposition === 'root') {
      tables[key] = rows.map(row => ({ ...row, root_version: epoch(row.root_version) }));
    } else if (disposition === 'subject') {
      tables[key] = rows.map(row => ({ ...row, credential_version: epoch(row.credential_version) }));
    } else if (disposition === 'credential') {
      tables[key] = rows.filter(row => !management.has(row.credential_id) && !/^management_[0-9a-f]{32}$/.test(row.credential_id))
        .map(row => ({ ...row, generation: epoch(row.generation) }));
    } else if (disposition === 'identity') {
      tables[key] = rows.map(row => ({ ...row, generation: epoch(row.generation) }));
    } else if (disposition === 'signer') {
      tables[key] = freshKeys;

    } else if (disposition === 'clinical') {
      const ranked = resendOrder.ranked(kind);
      logical.planRows({ kind, current: [], desired: rows });
      for (const row of rows) for (const name of ['srvCreated', 'srvModified']) {
        const value = row.doc[name];
        if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || BigInt(value) >= HISTORY_LIMIT || BigInt(value) > BigInt(floors.clock.last_stamp))) fail('METADATA_AHEAD', kind);
      }
      if (ranked) tables[key] = resendOrder.byRank(rows, row => row.resend_order);
    }
  }
  return freeze({ tables, floors, reset: reset.sort(), current: current.sort() });
}

module.exports = { plan, disposition (key) { if (!rules.has(key)) fail('TABLE_UNSUPPORTED', key); return rules.get(key); } };
