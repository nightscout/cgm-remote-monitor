#!/usr/bin/env node

'use strict';

// One command for the multitenant preview's opt-in test corpus: the suites
// that stay pending in the integration tier until an environment flag, a
// PostgreSQL admin URI, a MongoDB URI or a Vault address enables them
// (docs/multitenant-test-corpus.md holds the inventory as a table).
//
//   node scripts/test-multitenant.js                 run every suite
//   node scripts/test-multitenant.js --only <text>   suites whose path contains <text> (repeatable)
//   node scripts/test-multitenant.js --list          print the inventory and exit
//   node scripts/test-multitenant.js --record <file> also write the run record as JSON
//
// Unless NS_TEST_POSTGRES_ADMIN_URI is already set, the script starts one
// disposable PostgreSQL 16 container for the suites that share an admin URI;
// it starts one disposable MongoDB when a selected suite opens
// CUSTOMCONNSTR_mongo and the caller has not set it, and one disposable Vault
// dev server when a selected suite reads a Vault address from the
// environment. Suites that provision their own containers only get their
// flag. Every container runs on a random loopback port with generated
// credentials that live only in the child's environment; the script removes
// exactly the containers and anonymous volumes it created, by recorded id,
// and verifies they are gone. Exit status: 0 when every selected suite passed
// and at least one test ran; 1 on a failing test, zero passing tests or an
// unverifiable teardown; 2 on usage, inventory or provisioning errors.

const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const tiers = require('./test-tiers');
const parseEnv = require('../bin/with-env');

const ROOT = path.resolve(__dirname, '..');
// Opt-in suites live in the integration tier or, when they only report a cost, in the
// measurement tier (outside the correctness runs); both run here with the integration settings.
const TIER = 'integration';
const INVENTORY_TIERS = ['integration', 'measurement'];
const ENV_FILE = path.join(ROOT, 'tests/ci.test.env');
const LABEL = 'ns.multitenant.run';
const POSTGRES_DATABASE = 'nightscout_multitenant_test';
const IMAGES = {
  postgres: process.env.NS_MULTITENANT_POSTGRES_IMAGE || 'postgres:16',
  mongo: process.env.NS_MULTITENANT_MONGO_IMAGE || 'mongo:8.0',
  // The digest the suites pin for their own Vault containers.
  vault: process.env.NS_MULTITENANT_VAULT_IMAGE ||
    'hashicorp/vault@sha256:962a92876e168d68eaaa24b0b8b49bbce1cb63024060a67bba95cd158a366fc2'
};

// The corpus. `flags` are set in the child's environment; `shared` names the
// services the script provides (postgres sets NS_TEST_POSTGRES_ADMIN_URI,
// mongo sets CUSTOMCONNSTR_mongo, vault sets the `vaultEnv` pair); `own`
// names the containers the suite starts for itself through Docker; `gate` is
// how the suite reports when disabled.
const PENDING = 'pending opt-in';
const CRUD = { NS_ENTRIES_CRUD_HTTP_TEST: '1' };
const INVENTORY = [
  { file: 'tests/tenant-archive.integration.test.js', flags: {}, shared: ['postgres', 'mongo'], own: [], gate: PENDING },
  { file: 'tests/tenant-connector-subject.integration.test.js', flags: { NS_VAULT_DOCKER_TEST: '1' }, shared: ['postgres'], own: ['vault'], gate: PENDING },
  { file: 'tests/tenant-connector-first-poll.integration.test.js', flags: { NS_VAULT_DOCKER_TEST: '1' }, shared: ['postgres'], own: ['vault'], gate: PENDING,
    note: 'connector first poll into an empty tenant: writes one at a time, no 503 on the first frame' },
  { file: 'tests/legacy-move-credential-import.integration.test.js', flags: { NS_VAULT_DOCKER_TEST: '1' }, shared: ['postgres'], own: ['vault'], gate: PENDING },
  { file: 'tests/role-readiness.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING },
  { file: 'tests/storage-hint.test.js', flags: { NS_S2_STORAGE_HINT_PG_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'spike S2: APIv3 /storage live events from the api post-commit hint, hint-removed and stale-generation controls, APIv1 parity' },
  { file: 'tests/api-tenant-lru.integration.test.js', flags: { NS_API_TENANT_LRU_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING },
  { file: 'tests/connection-pool-bound.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'configured pool size bounds serving backends after connection admission retired (census C-06)' },
  { file: 'tests/trusted-policy-check.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'round 6 C6(3)-(4): trusted evaluator and outbox USING (true) policies; writes stay bound; privilege test red for TO PUBLIC, a serving role and a trusted clinical write' },
  { file: 'tests/pgstream-assigned-worker.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'independent fixed-roster worker processes, native held-backend replacement and stale completion refusal' },
  { file: 'tests/evaluator-recovery.integration.test.js', flags: { NS_EVALUATOR_RECOVERY_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'writer-driven recovery on the actual role: held-tenant isolation, pending mark across process-group death, recovered due work, unstamped activity mark, generation-advance refusal' },
  { file: 'tests/evaluator-statements.integration.test.js', flags: { NS_EVALUATOR_STATEMENTS_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'statements per accepted write and per time-only cycle on the actual evaluator role, by pool and kind' },
  { file: 'tests/native-operation-control-readiness.integration.test.js', flags: { NS_PGSTREAM_ROLE_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'native source-selected control reads and exact consumer-port operational re-admission; column/schema/identity and held-backend refusal controls' },
  { file: 'tests/realtime-completed-readiness.integration.test.js', flags: { NS_PGSTREAM_ROLE_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'native completed-output role schema, exact metadata update grants, input clinical read refusal and family admission controls' },
  { file: 'tests/pgstream-typed-migration.integration.test.js', flags: { NS_PGSTREAM_ROLE_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'typed catalogue replay, exact bigint/null/epoch codecs, bounded legacy admission, durable receipt COMMIT and revision recovery' },
  { file: 'tests/pgstream-typed-checkpoint.integration.test.js', flags: { NS_PGSTREAM_ROLE_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'native typed observed/completed/due/output state and independent output handoff with current source authority' },
  { file: 'tests/postgres-indexed-lookup.test.js', flags: {}, shared: ['postgres', 'mongo'], own: [], gate: PENDING,
    note: 'upload target, _id and identifier lookups (v3 read/create/update/delete, v1 identifier uploads) read an index range, not the tenant history; answers equal to MongoDB for every bounded field' },
  { file: 'tests/profile-window-bounded.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'the working-set profile read from the start-time index equals the read over every profile and examines only the winner and its ties' },
  { file: 'tests/migrations-concurrent-index.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'a single-index migration builds CONCURRENTLY on a populated table: writer insert during the build, INVALID leftover replaced, ledger row after the index is valid, own build bound' },
  { file: 'tests/lean-clinical-codec.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'typed ID, label and document reconstruction from persisted PostgreSQL values' },
  { file: 'tests/lean-clinical-layout.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'typed view and native clinical reconstruction, PostgreSQL numeric precision and RLS isolation' },
  { file: 'tests/lean-clinical-restore.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'cross-installation export and restore of tenant UUIDs, typed IDs, labels, receipts and exact extras' },
  { file: 'tests/lean-clinical-write.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'typed clinical inserts, exact extras on patch, clocked changes and treatment key indexes' },
  { file: 'tests/catalogue-encoder.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'S0-encoder: entries and treatments rows it encodes read back as the documents, fractional dates included' },
  { file: 'tests/round3-catalogue-controls.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'round-3 catalogue refusals: twelve-byte lean keys, no dateless entry, device-status _id and created_at' },
  { file: 'tests/round3-depth-reads.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'client reads bounded by depth: dateString range and treatments created_at sort' },
  { file: 'tests/round3-entries-key.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'entries resend key: one-statement insert, merge, revival of a deleted holder, refused moves onto another record' },
  { file: 'tests/forward-migrations.integration.test.js', flags: { NS_MIGRATION_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING,
    note: 'a forward-only migration equals a fresh install, with a red control' },
  { file: 'tests/postgres-connection-jit.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'O1: JIT off on every multitenant serving connection; a caller option still replaces it' },
  { file: 'tests/migration-role-activity-screen.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'O7: migration role grants pass the operator activity screen; the recommission control refuses' },
  { file: 'tests/lean-storage-keys.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'actual tenant key and private label allocation, read-only/serving roles, transactional rollback and concurrent first-use' },
  { file: 'tests/lean-helper-grants.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'lean clinical, sealed device-status and storage-key helpers: no PUBLIC EXECUTE, only the owner and granted roles' },
  { file: 'tests/realtime-window-role.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'realtime window role (C6(3)): bound-tenant reads only, cross-tenant and unbound see nothing, every write refused; break-it controls' },
  { file: 'tests/cohort-tools.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'round-4 cohort tools smoke: leakproof lint on the installed catalogue and the N-sweep at 0, 1,000 and 10,000 tenants (C3(1), C3(2))' },
  { file: 'tests/realtime-window-read.integration.test.js', flags: { NS_S1_LEVEL_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'realtime window read (C2(5)): the frame built from the window role equals the evaluator component over the same window (RT4)' },
  { file: 'tests/realtime-window-incremental.integration.test.js', flags: { NS_S1_LEVEL_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'realtime incremental window (P6, C3(9)): a write re-reads only the changed rows; the frame equals a full re-read' },
  { file: 'tests/lean-label-keys.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'label keys held per tenant by restore generation (A3): no binding statement for known labels; a restore forgets them' },
  { file: 'tests/recommission-verification-pages.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'credential verification reads only the bound tenant\'s activated recommissions (C3 Open index): <= 20 pages at 9,000 rows of other tenants' },
  { file: 'tests/lean-clinical-roundtrip.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'lean document round-trip (C3(3)): the Node rebuild equals the written document and the round-3 view (S4b)' },
  { file: 'tests/devicestatus-sealing.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'tenant-day sealing: one verified compressed row per (tenant, day) keyed by the storage tenant key, unchanged reads across the seal, edits, deletes and late arrivals of a sealed day under the seal lock, tenant identity' },
  { file: 'tests/postgres-latest-devicestatus.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'v1 latest status under RLS, whole-page array refusal, tie membership and index-bounded history reads' },
  { file: 'tests/stage-lag-metrics.integration.test.js', flags: { NS_PGSTREAM_ROLE_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'completion lag (M1) uses the older of the api pending mark and the evaluator hint mark; an injected completion delay shows in the histogram' },
  { file: 'tests/pgstream-bootstrap-batch.integration.test.js', flags: { NS_PGSTREAM_ROLE_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'native bounded typed bootstrap receipts preserve completed output, due work, pending age and unknown checkpoint fields' },
  { file: 'tests/pgstream-checkpoint.integration.test.js', flags: { NS_PGSTREAM_ROLE_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'native typed observed/completed/output/due atomicity, owner loss and retained-overdue cold serve boot without another clinical write' },
  { file: 'tests/pgstream-single-receipt.integration.test.js', flags: { NS_PGSTREAM_ROLE_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'native single typed receipt metadata patches preserve clinical output and monotone control state; rollback and old-transfer RED control' },
  { file: 'tests/preview-entries-acquisition.integration.test.js', flags: { NS_REST_ACQUISITION_NATIVE: '1' }, shared: [], own: ['postgres'], gate: PENDING,
    note: 'actual preview entries read/write, current-authority and restore refusal on owned pinned PostgreSQL; operation-window adapter is a refusal protocol' },
  { file: 'tests/rest-fused-authority.integration.test.js', flags: { NS_REST_FUSED_AUTHORITY_NATIVE: '1' }, shared: [], own: ['postgres'], gate: PENDING,
    note: 'one tenant transaction for current verifier and authority reads under the actual operation window; revocation, rotation, maintenance, suspension and generation refusal' },
  { file: 'tests/realtime-placement-owner.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'actual held realtime worker owner exclusion, backend loss and independent worker' },
  { file: 'tests/settings-screen-lifecycle.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'display settings screen at open and owner check only: no catalogue statement in any read, unsafe-grant refusal and not-ready health, ablation controls' },
  { file: 'tests/connector-sources.integration.test.js', flags: { NS_VAULT_DOCKER_TEST: '1' }, shared: ['postgres'], own: ['vault'], gate: PENDING,
    note: 'durable registry connector definitions, encrypted credentials and independent revision refresh; fixture-owned Vault' },
  { file: 'tests/legacy-move.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'LMOVE-CONTROLLER gate (LM-K2 steps): a synthetic cohort through every independent step over HTTP and the CLI on the PostgreSQL record; signals instead of ordering guards' },
  { file: 'tests/legacy-move-generation.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'LM-K2 gate: the load step advances the tenant generation through the restore maintenance window; red control: without it a reader stays on the old generation' },
  { file: 'tests/legacy-move-generation-native.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'the load step advances the generation on the native lifecycle catalogue with the O7 migration grants (selection carried through); controls: no selection refuses, the migration role holds the readiness grants and no deletion-state UPDATE' },
  { file: 'tests/restore-authority-revocation.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'C6(5) restore authority per deployment and operator role (2026-12-01): native catalogue brought forward to 0013; no row admits, an inactive row revokes (controller and policy), an active row is harmless, a serving identity stays refused' },
  { file: 'tests/admin-restore-authority.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'C6(3) admin / C6(5) (2026-12-01): PUT /v1/tenants/{id}/restore-authority/{role} revokes (window refused) and restores (re-admitted); unknown, serving, admin and owner roles refused; the admin login gains exactly SELECT, INSERT, UPDATE(active) and its own policies; operator and serving logins cannot write the table' },
  { file: 'tests/legacy-move-load-join.integration.test.js', flags: {}, shared: ['postgres', 'mongo'], own: [], gate: PENDING,
    note: 'candidate 2 join: the load step runs the real nightscout load (MongoDB source, lean target), keeps refused values in status, then advances the generation over committed rows; control: no target, no advance' },
  { file: 'tests/legacy-move-runbook-load.integration.test.js', flags: {}, shared: ['postgres', 'mongo'], own: [], gate: PENDING,
    note: 'candidate 2 rehearsal: the runbook sh blocks (Shadow, Flip, Rollback, Flip, Retire) with the real nightscout load and the restore-window generation; other ports are the lab fakes' },
  { file: 'tests/registry-realtime-settings.integration.test.js', flags: { NS_VAULT_DOCKER_TEST: '1' }, shared: ['postgres'], own: ['vault'], gate: PENDING,
    note: 'registry realtime persisted D15 settings, HTTP/socket serialization and missing-state refusal; fixture-owned Vault' },
  { file: 'tests/registry-human-session.integration.test.js', flags: { NS_VAULT_DOCKER_TEST: '1' }, shared: ['postgres'], own: ['vault'], gate: PENDING,
    note: 'registry-provisioned human keys and durable PostgreSQL sessions; fixture owns Vault' },
  { file: 'tests/tenant-insertion-upgrade.integration.test.js', flags: { NS_TENANT_INSERTION_UPGRADE_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'populated entries upgrade and empty-table guard for the three socket catalogues through the actual runner' },
  { file: 'tests/tenant-insertion-readiness.integration.test.js', flags: { NS_TENANT_INSERTION_READINESS_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'four sequence-backed clinical schemas, reader/writer/restore grants, inherited witness privileges and forced RLS on the seal lock' },
  { file: 'tests/owner-configuration.integration.test.js', flags: { NS_OWNER_CONFIGURATION_DOCKER_TEST: '1' }, shared: ['postgres'], own: ['vault'], gate: PENDING,
    note: 'explicit configure authority, actual owner settings CAS/history and DATA presentation-only reads; separate from original owner9' },
  { file: 'tests/owner-preview.integration.test.js', flags: { NS_OWNER_PREVIEW_TEST: '1' }, shared: [], own: ['postgres', 'vault'], gate: PENDING,
    note: 'actual headless tenant-admin CLI workers; operator-provisioned synthetic management credentials, no human issuer' },
  { file: 'tests/tenant-socket-order-capability.integration.test.js', flags: { NS_SOCKET_ORDER_CAPABILITY_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'experimental optional successor; old catalogue MIG_UNKNOWN and populated upgrade refusal are expected' },

  { file: 'tests/tenant-socket-data-forwarding.integration.test.js', flags: { NS_SOCKET_DATA_FORWARDING_TEST: '1' }, shared: ['postgres', 'mongo'], own: [], gate: PENDING,
    note: 'real sockets; pinned AAPS DATA pattern replay, not an actual Android binary; selected fixture transport only' },

  { file: 'tests/postgres-connection.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING },
  { file: 'tests/postgres-entries-read.test.js', flags: {}, shared: ['postgres', 'mongo'], own: [], gate: PENDING },
  { file: 'tests/postgres-entries-write.test.js', flags: {}, shared: ['postgres', 'mongo'], own: [], gate: 'describe.skip, silent' },
  { file: 'tests/api3.entries-crud.http.test.js', flags: CRUD, shared: ['postgres', 'mongo'], own: [], gate: PENDING },
  { file: 'tests/fractional-entry-date.integration.test.js', flags: CRUD, shared: ['postgres', 'mongo'], own: [], gate: PENDING,
    note: 'fractional entry dates on v1, v3 and the legacy move load, single site against both multitenant layouts' },
  { file: 'tests/tenant-entries-batch-deadline.integration.test.js', flags: CRUD, shared: ['postgres', 'mongo'], own: [], gate: PENDING,
    note: 'API v1 entries batch over the shipping HTTP path: finishes or is refused with 503 and nothing written, never a 500 with a timed-out rollback' },
  { file: 'tests/tenant-rest-entries.integration.test.js', flags: CRUD, shared: ['postgres', 'mongo'], own: [], gate: PENDING },
  { file: 'tests/tenant-rest-identifier-race.integration.test.js', flags: CRUD, shared: ['postgres', 'mongo'], own: [], gate: PENDING },
  { file: 'tests/tenant-rest-identity-differential.integration.test.js', flags: CRUD, shared: ['postgres', 'mongo'], own: [], gate: PENDING },
  { file: 'tests/tenant-frame-concurrency.integration.test.js', flags: CRUD, shared: ['postgres', 'mongo'], own: [], gate: PENDING },
  { file: 'tests/tenant-durable-replay.integration.test.js', flags: { NS_TENANT_DURABLE_REPLAY_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING },
  { file: 'tests/tenant-projection-evaluator.integration.test.js', flags: { NS_TENANT_PROJECTION_EVALUATOR_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING },
  { file: 'tests/tenant-current-state-recovery-proof.integration.test.js', flags: { NS_M5_CURRENT_STATE_PROOF_TEST: '1' }, shared: ['postgres'], own: ['vault'], gate: PENDING,
    note: 'bounded current-state acquisition and provisioned registry evaluator lifecycle; writer-driven registry lifecycle and explicit retired static-product refusal; fixture-owned Vault; no notification/provider acceptance' },
  { file: 'tests/tenant-alarm-state.integration.test.js', flags: { NS_TENANT_ALARM_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'durable tenant-wide alarm suppression and consumed output; actual private transport acceptance is separate' },
  { file: 'tests/tenant-notifications.integration.test.js', flags: { NS_TENANT_NOTIFICATIONS_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'durable notification intent, attempt/retry identity and selected-consumer semantics; no device-delivery claim' },
  { file: 'tests/evaluator-consumer-statements.integration.test.js', flags: { NS_EVALUATOR_CONSUMERS_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'statements per quiet and per alarming accepted write on the actual evaluator role with its notification consumer' },
  { file: 'tests/evaluator-consumers.integration.test.js', flags: { NS_EVALUATOR_CONSUMERS_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'actual selected evaluator role, committed private producer state/outbox, controlled UDS sink and current ACK semantics; real recipient delivery is separate' },
  { file: 'tests/tenant-activity.integration.test.js', flags: { NS_EVALUATOR_CONSUMERS_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'pause/suspend eligibility: evaluator work lists from eligible tenants, recompute on unpause, other tenants unaffected' },
  { file: 'tests/evaluator-consumer-timer-churn.integration.test.js', flags: { NS_EVALUATOR_CONSUMERS_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'stale producer selection under evaluator timer churn is reselected, not refused; NS_CONSUMER_* knobs are for measurement' },
  { file: 'tests/evaluator-consumer-load.integration.test.js', flags: { NS_EVALUATOR_CONSUMERS_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'consumer wakes and producer selections per window with content-change revisions; NS_CONSUMER_LOAD_* knobs are for measurement' },
  { file: 'tests/tenant-registry.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'decision tenant-registry: definer lookup/revision/enumeration narrowness, per-tenant RLS on attributes, attribute check' },
  { file: 'tests/tenant-registry-provision.integration.test.js', flags: { NS_VAULT_DOCKER_TEST: '1' }, shared: ['postgres'], own: ['vault'], gate: PENDING,
    note: 'decision provisioning-split: idempotent provisioning, injected failures leave no partial tenant, bounded batches' },
  { file: 'tests/legacy-move-comparator.integration.test.js', flags: { NS_LMOVE_COMPARE_TEST: '1' }, shared: [], own: ['postgres', 'vault', 'mongo'], gate: PENDING,
    note: 'LMOVE-COMPARE: a single site on a lab-owned MongoDB and tenant A of the multitenant preview api (lab-owned PostgreSQL and Vault) compared record by record, alarms and repair by window' },
  { file: 'tests/legacy-move-settings.integration.test.js', flags: { NS_VAULT_DOCKER_TEST: '1' }, shared: ['postgres'], own: ['vault'], gate: PENDING,
    note: 'LMOVE-SETTINGS: a legacy environment carried through the settings port gives the single site\'s status settings and evaluator thresholds, alarms, features and plugin settings; delivery only after applyDelivery; a default tenant has a default single site\'s alarms; spawns the api role as a child' },
  { file: 'tests/admin-provisioning.integration.test.js', flags: { NS_VAULT_DOCKER_TEST: '1' }, shared: ['postgres'], own: ['vault'], gate: PENDING,
    note: 'decision operator-rest-api: provisioning REST on the admin role and the `nightscout admin provision` client (secret never on stdout/stderr); spawns the shipping CLI as a child' },
  { file: 'tests/tenant-registry-operator.integration.test.js', flags: { NS_VAULT_DOCKER_TEST: '1' }, shared: ['postgres'], own: ['vault'], gate: PENDING,
    note: 'operator provisioning: inspection, refusal on partial failure (Vault refusal/outage/wrong key, killed admin role, alias race, unregistered rows, lock collision, unprepared store) and safe retry; spawns the shipping CLI and admin role as children' },
  { file: 'tests/registry-tenant-set.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'demand registry discovery: constant boot SQL at 10 and 1000 tenants, live add without restart, removal (the polled start/restart cases went with fixed-roster mode, R3)' },
  { file: 'tests/api-registry.integration.test.js', flags: { NS_VAULT_DOCKER_TEST: '1' }, shared: ['postgres'], own: ['vault'], gate: PENDING,
    note: 'decision tenant-registry: api in registry mode serves a tenant provisioned while running within the refresh bound; spawns the shipping CLI as a child' },
  { file: 'tests/postgres-tenant-scan.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'scanTenants: one READ ONLY round trip under each tenant\'s forced-RLS binding' },
  { file: 'tests/tenant-api-write-cost.integration.test.js', flags: { NS_TENANT_COMMIT_CLOCK_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'canonical history writes versus non-history work across one and three API storage pools; SQL/lock cost only, not process capacity' },
  { file: 'tests/tenant-write-clock-complete.integration.test.js', flags: { NS_TENANT_COMMIT_CLOCK_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'decision write-clock-complete: every supported write advances the clock, hard deletes also last_delete_stamp' },
  { file: 'tests/v1-resend-official-parity.integration.test.js', flags: { NS_V1_RESEND_PARITY_TEST: '1' }, shared: ['mongo'], own: ['postgres', 'vault'], gate: PENDING,
    note: 'v1 device status and profile re-send outcome parity with official/dev (INC-P2; entries differ by C4(3)); also needs NS_OFFICIAL_DEV_TREE from the caller, pending without it' },
  { file: 'tests/evaluator-wake.integration.test.js', flags: { NS_TENANT_PROJECTION_EVALUATOR_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'work on change: lost wake, duplicate delivery, restart, hard delete and unstamped update re-evaluated, idle, eviction' },
  { file: 'tests/evaluator-cost.integration.test.js', flags: { NS_TENANT_PROJECTION_EVALUATOR_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'evaluator cost lane C/D/E: copies stay independent of plugin mutation' },
  { file: 'tests/views-keep.integration.test.js', flags: { NS_TENANT_PROJECTION_EVALUATOR_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'evaluator cost lane B: a kept working set re-cut equals a fresh load' },
  { file: 'tests/projection-total-order.integration.test.js', flags: { NS_TENANT_PROJECTION_EVALUATOR_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'decision view-reads-total-order: SQL and in-process paths agree, ties broken on the insertion ordinal' },
  { file: 'tests/evaluator-consumer-wake.integration.test.js', flags: { NS_EVALUATOR_CONSUMERS_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'consumers on change: an idle tenant is not polled; a new alarm is delivered by the revision wake' },
  { file: 'tests/evaluator-effect-idempotency.integration.test.js', flags: { NS_EVALUATOR_EFFECT_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING,
    note: 'fresh-owner warm barrier, unavailable-model repeat-clock durability, identical-effect recovery and genuine due repeat; actual bounded operation windows/outbox, fixed synthetic clinical output, pinned owned PostgreSQL and verified cleanup' },
  { file: 'tests/evaluator-job-context.integration.test.js', flags: { NS_EVALUATOR_JOB_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING,
    note: 'trusted evaluator scheduling, one physical lifetime client, durable outbox accepted handoff/repeat, nested admission, pause/suspend and late callback controls; owns pinned PostgreSQL and cleanup' },
  { file: 'tests/postgres-cohort-snapshot.integration.test.js', flags: { NS_COHORT_SNAPSHOT_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING,
    note: 'bounded constructor admission cuts, continuous independent constructor stream, timeout and native role/datastore refusal; own pinned PostgreSQL and cleanup' },
  { file: 'tests/datastore-probe.integration.test.js', flags: { NS_DATASTORE_RECOVERY_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING,
    note: 'decision datastore-loss-before-window-retirement: plain connection probe without an operation window, with probe-removed red control' },
  { file: 'tests/datastore-recovery.integration.test.js', flags: { NS_DATASTORE_RECOVERY_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING,
    note: 'PostgreSQL restart, stop/start and backend termination under the actual operation window, lifetime sessions, storage pool and recovery supervisor; own pinned PostgreSQL on a fixed loopback port and cleanup' },
  { file: 'tests/operation-window-epoch.integration.test.js', flags: { NS_OPERATION_WINDOW_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING,
    note: 'restore fence and catalogue admission epoch with the deployment plan\'s catalogue and grants' },
  { file: 'tests/tenant-generation-restore.integration.test.js', flags: { NS_OPERATION_WINDOW_MINIMUM_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING,
    note: 'real evaluator startup snapshot, overlapping generation changes and tenant cache retirement retry' },
  { file: 'tests/operation-window-minimum-native.integration.test.js', flags: { NS_OPERATION_WINDOW_MINIMUM_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING,
    note: 'admin pre-start screening, live permission/tenant/restore/COMMIT fences and absence of warm global digest queries; baseline-only counter stays optional' },
  { file: 'tests/tenant-operations.integration.test.js', flags: { NS_TENANT_OPERATIONS_PG_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING,
    note: 'schema upgrade and original-tenant PostgreSQL COPY roundtrip with ciphertext and forced row-level security' },
  { file: 'tests/tenant-commit-clock-port.integration.test.js', flags: { NS_TENANT_COMMIT_CLOCK_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING },
  { file: 'tests/tenant-commit-clock-http.integration.test.js', flags: { NS_TENANT_COMMIT_CLOCK_HTTP_DOCKER_TEST: '1' }, shared: [], own: ['postgres', 'vault'], gate: PENDING,
    note: 'functional cases enabled; benchmark remains pending unless NS_TENANT_COMMIT_CLOCK_BENCHMARK=1' },
  { file: 'tests/management-sessions.integration.test.js', flags: { NS_MANAGEMENT_SESSIONS_DOCKER_TEST: '1' }, shared: [], own: ['postgres', 'vault'], gate: PENDING,
    note: 'private operator issuance; current owner/key fencing, real Vault rotation, lifecycle shared lease and live issuer census' },
  { file: 'tests/m7-diagnostics.integration.test.js', flags: { NS_M7_DIAGNOSTICS_DOCKER_TEST: '1' }, shared: [], own: ['postgres', 'vault'], gate: PENDING,
    note: 'same-source diagnostics ON/OFF; real heldpool/pg_sleep, actual CLI heldresponse, current authorization, B continuity and restore drain' },
  { file: 'tests/operation-lifetime-discriminator.integration.test.js', flags: { NS_OPERATION_LIFETIME_DOCKER_TEST: '1' }, shared: [], own: ['postgres', 'vault'], gate: PENDING,
    note: 'open HTTP response remains independent of replacement and later tenant work observes the new generation' },
  { file: 'tests/tenant-restore-resume.integration.test.js', flags: { NS_RESTORE_RESUME_DOCKER_TEST: '1' }, shared: [], own: ['postgres', 'vault'], gate: PENDING,
    note: 'restore claim, resume before or after replacement, actual API CLI processes and tenant row policies' },
  { file: 'tests/api-fixed-roster-serving.integration.test.js', flags: { NS_API_ROSTER_SERVING_DOCKER_TEST: '1' }, shared: [], own: ['postgres', 'vault'], gate: PENDING,
    note: 'two actual API CLI processes, retryable suspension, cache refresh after offline rejoin and neighbor progress' },
  { file: 'tests/multitenant-preview-replicas.integration.test.js', flags: { NS_MULTITENANT_PREVIEW_REPLICAS_DOCKER_TEST: '1' }, shared: [], own: ['postgres', 'vault'], gate: PENDING,
    note: 'spawns the shipping CLI as independent processes on one host' },
  { file: 'tests/role-vault-token-scope.integration.test.js', flags: { NS_ROLE_VAULT_TOKEN_SCOPE_DOCKER_TEST: '1' }, shared: [], own: ['postgres', 'vault'], gate: PENDING,
    note: 'registry-mode api role Vault token: reaches its key purposes on its mount, refused for other purposes, operations, key management and another mount' },
  { file: 'tests/tenant-rest-derived.integration.test.js', flags: { NS_REST_DERIVED_HTTP_TEST: '1' }, shared: ['postgres', 'mongo'], own: [], gate: PENDING },
  { file: 'tests/tenant-rest-treatments.integration.test.js', flags: { NS_REST_TREATMENTS_HTTP_TEST: '1' }, shared: ['postgres', 'mongo'], own: [], gate: PENDING },
  { file: 'tests/follower-window-http.integration.test.js', flags: { NS_FOLLOWER_WINDOW_HTTP_TEST: '1' }, shared: ['postgres', 'mongo'], own: [], gate: PENDING,
    note: 'header count-only v1 treatments and device status read a page: same answer as the whole cache window and as MongoDB (ties, exceptional times, deletes, empty tenant, sealed days), rows examined bounded by the count' },
  { file: 'tests/tenant-rest-context.integration.test.js', flags: { NS_REST_CONTEXT_HTTP_TEST: '1' }, shared: ['postgres', 'mongo'], own: ['vault'], gate: PENDING },
  { file: 'tests/tenant-rest-device-activity.integration.test.js', flags: { NS_REST_DEVICE_ACTIVITY_TEST: '1' }, shared: ['postgres', 'mongo'], own: [], gate: PENDING },
  { file: 'tests/copy-table-capture.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'lifecycle COPY capture keeps each CopyData payload (an export larger than one network read parses exactly)' },
  { file: 'tests/tenant-rest-profile-food.integration.test.js', flags: { NS_PROFILE_FOOD_HTTP_TEST: '1' }, shared: ['postgres', 'mongo', 'vault'], own: [], gate: PENDING,
    vaultEnv: { address: 'NS_PROFILE_FOOD_VAULT_ADDRESS', token: 'NS_PROFILE_FOOD_VAULT_TOKEN' },
    note: 'mounts transit at the fixed path "transit": one run per Vault' },
  { file: 'tests/tenant-rest-settings-differential.integration.test.js', flags: { NS_SETTINGS_DIFFERENTIAL_TEST: '1' }, shared: ['postgres', 'mongo', 'vault'], own: [], gate: PENDING,
    vaultEnv: { address: 'NS_SETTINGS_VAULT_ADDRESS', token: 'NS_SETTINGS_VAULT_TOKEN' } },
  { file: 'tests/postgres-migrations.integration.test.js', flags: { NS_MIGRATION_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING },
  { file: 'tests/mongodb-migrations.integration.test.js', flags: { NS_MIGRATION_MONGO_DOCKER_TEST: '1' }, shared: [], own: ['mongo'], gate: PENDING,
    note: 'mongo:8.0.34 replica set' },
  { file: 'tests/postgres-secrets.integration.test.js', flags: { NS_SECRETS_POSTGRES_DOCKER_TEST: '1', NS_VAULT_DOCKER_TEST: '1' }, shared: [], own: ['postgres', 'vault'], gate: PENDING,
    note: 'NS_VAULT_DOCKER_TEST=1 enables its one backup-restore case, which starts raft Vaults' },
  { file: 'tests/vault-secrets.integration.test.js', flags: { NS_VAULT_DOCKER_TEST: '1' }, shared: [], own: ['vault'], gate: PENDING },
  { file: 'tests/tenant-key-retention.integration.test.js', flags: { NS_KEY_RETENTION_DOCKER_TEST: '1' }, shared: [], own: ['postgres', 'vault'], gate: PENDING,
    note: 'post-deletion 30-day key retention: destroys Transit keys in its own Vault dev' },
  { file: 'tests/tenant-native-recommission.integration.test.js', flags: { NS_TENANT_RECOMMISSION_PG_VAULT_TEST:'1' }, shared: [], own: ['postgres','vault'], gate: PENDING, note:'native typed source restore and seven-domain exact recommission without pool intake machinery' },
  { file: 'tests/tenant-entries-http.integration.test.js', flags: { NS_TENANT_HTTP_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING },
  { file: 'tests/tenant-credential-http.integration.test.js', flags: { NS_TENANT_CREDENTIAL_HTTP_DOCKER_TEST: '1' }, shared: ['mongo'], own: ['postgres'], gate: PENDING,
    note: 'owns its PostgreSQL; its differential cases open CUSTOMCONNSTR_mongo' },
  { file: 'tests/s1-level-triggered.integration.test.js', flags: { NS_S1_LEVEL_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'writer-driven level-triggered evaluator: sweep-only, lost hint recovered from the pending mark, restore generation fence, hard delete' },
  { file: 'tests/s1b-window-rows.integration.test.js', flags: { NS_S1_LEVEL_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'index-bounded level window returns the rows single-tenant MongoDB queries return' },
  { file: 'tests/resident-window.integration.test.js', flags: { NS_RESIDENT_WINDOW_TEST: '1' }, shared: ['postgres'], own: [], gate: PENDING,
    note: 'resident window: tail reads from the writers\' window marks equal the bounded full read; controls; migration 0009 brought forward' },
  { file: 'tests/writer-driven-pending.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'pending mark under the work-v2 tenant isolation policy and the core pending-writer grants; provisioning typed row' },
  { file: 'tests/writer-driven-schema.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'writer-driven evaluator start check: every ledger it reads, lifecycle included, equals the reviewed catalogue; one typed refusal' },
  { file: 'tests/read-statement-read-only.integration.test.js', flags: {}, shared: ['postgres'], own: [], gate: PENDING,
    note: 'readStatement backends start read-only: PostgreSQL refuses writes with 25006, one statement per read' },
  { file: 'tests/realtime-socket-write-authority.integration.test.js', flags: { NS_TENANT_AUTHORITY_POSTGRES_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING,
    note: 'forwarded socket writes are authorized once, at their own api admission (decision credential-rotation-next-request)' },
  { file: 'tests/tenant-authorization-postgres.integration.test.js', flags: { NS_TENANT_AUTHORITY_POSTGRES_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING },
  { file: 'tests/subject-management-http.integration.test.js', flags: { NS_SUBJECT_MANAGEMENT_HTTP_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING },
  { file: 'tests/subject-admin-postgres.integration.test.js', flags: { NS_SUBJECT_ADMIN_POSTGRES_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING },
  { file: 'tests/tenant-ownership-postgres.integration.test.js', flags: { NS_TENANT_OWNERSHIP_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING,
    note: 'operator-assisted add/transfer/recover with concurrent-transfer and foreign-authority controls over the private ownership service' },
  { file: 'tests/admin-role-ownership.integration.test.js', flags: { NS_ADMIN_ROLE_DOCKER_TEST: '1' }, shared: [], own: ['postgres', 'vault'], gate: PENDING,
    note: 'spawns `nightscout multitenant admin` in registry mode over a provisioned tenant; ownership operations on the admin listener with the deployment plan\'s ownership_operator grants' },
  { file: 'tests/owner-subject-policy.integration.test.js', flags: { NS_OWNER_SUBJECT_POLICY_DOCKER_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING },
  { file: 'tests/tenant-rest-authority-review.test.js', flags: { NS_REST_AUTHORITY_REVIEW_TEST: '1' }, shared: [], own: ['postgres'], gate: PENDING },
  { file: 'tests/storage-port-contract.integration.test.js', flags: { NS_STORAGE_PORT_CONTRACT_DOCKER_TEST: '1' }, shared: [], own: ['postgres', 'mongo'], gate: PENDING,
    note: 'mongo:8.0' },
  { file: 'tests/tenant-frame-acquisition.integration.test.js', flags: { NS_FRAME_ACQUISITION_TEST: '1' }, shared: [], own: ['postgres', 'mongo'], gate: PENDING,
    note: 'mongo:8.0.34' },
  { file: 'tests/tenant-rest-client-replay.integration.test.js', flags: { NS_REST_CLIENT_REPLAY_TEST: '1' }, shared: [], own: ['postgres', 'vault'], gate: PENDING,
    note: 'spawns the shipping CLI as a child' },
  { file: 'tests/multitenant-preview-process.integration.test.js', flags: { NS_MULTITENANT_PREVIEW_PROCESS_DOCKER_TEST: '1' }, shared: [], own: ['postgres', 'vault'], gate: PENDING,
    note: 'spawns the shipping CLI as a child' }
];

function log (message) {
  console.error('# multitenant: ' + message);
}

function docker (args, options) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, ...options }).trim();
}

function dockerFails (args) {
  try { docker(args); return false; } catch (error) { return error; }
}

function usage () {
  console.error('usage: test-multitenant.js [--list] [--only <text>]... [--record <file>]');
  return 2;
}

function parseArgs (argv) {
  const options = { list: false, only: [], record: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--list') options.list = true;
    else if (arg === '--only' && argv[i + 1]) options.only.push(argv[++i]);
    else if (arg === '--record' && argv[i + 1]) options.record = path.resolve(argv[++i]);
    else return null;
  }
  return options;
}

// Inspect executable source, not mentions in fixture documents, comments or
// source-code examples. Babel is an existing direct test/build dependency; no
// repository Babel config/plugins or test code are executed by this parse.
function classifyOptInSource (text) {
  const babel = require('@babel/core');
  const ast = babel.parseSync(text, { configFile: false, babelrc: false, sourceType: 'unambiguous' });
  const reads = new Set(); let optIn = false, unknownEnvironmentRead = false;
  const member = p => p && (p.isMemberExpression() || p.isOptionalMemberExpression());
  function key (p, computed) {
    if (!computed && p.isIdentifier()) return p.node.name;
    if (p.isStringLiteral()) return p.node.value;
    if (p.isTemplateLiteral() && !p.node.expressions.length) return p.node.quasis[0].value.cooked;
    return null;
  }
  function processObject (p, seen = new Set()) {
    if (!p?.node) return false;
    if (p.isIdentifier({name: 'process'}) && !p.scope.getBinding('process')) return true;
    if (member(p) && key(p.get('property'), p.node.computed) === 'process' &&
        p.get('object').isIdentifier() && ['globalThis', 'global'].includes(p.node.object.name) && !p.scope.getBinding(p.node.object.name)) return true;
    if (p.isCallExpression() && p.get('callee').isIdentifier({name: 'require'}) && !p.scope.getBinding('require') &&
        p.node.arguments.length === 1 && p.get('arguments.0').isStringLiteral() && ['process', 'node:process'].includes(p.node.arguments[0].value)) return true;
    if (p.isIdentifier()) {
      const binding = p.scope.getBinding(p.node.name);
      if (!binding || seen.has(binding)) return false;
      seen.add(binding);
      if (binding.path.isVariableDeclarator() && binding.path.get('id').isIdentifier()) return processObject(binding.path.get('init'), seen);
      if (binding.path.isImportDefaultSpecifier() || binding.path.isImportNamespaceSpecifier()) return ['process', 'node:process'].includes(binding.path.parent.source.value);
    }
    return false;
  }
  function environment (p, seen = new Set()) {
    if (!p?.node) return false;
    if (member(p) && key(p.get('property'), p.node.computed) === 'env' && processObject(p.get('object'))) return true;
    if (!p.isIdentifier()) return false;
    const binding = p.scope.getBinding(p.node.name);
    if (!binding || seen.has(binding) || !binding.path.isVariableDeclarator()) return false;
    seen.add(binding);
    const declaration = binding.path;
    if (declaration.get('id').isIdentifier()) return environment(declaration.get('init'), seen);
    if (declaration.get('id').isObjectPattern() && processObject(declaration.get('init'))) {
      return declaration.get('id.properties').some(property => property.isObjectProperty() &&
        key(property.get('key'), property.node.computed) === 'env' && property.get('value').isIdentifier({name: p.node.name}));
    }
    return false;
  }
  function add (name) { if (typeof name === 'string') reads.add(name); }
  function pattern (p) {
    if (!p.isObjectPattern()) return;
    for (const property of p.get('properties')) if (property.isObjectProperty()) add(key(property.get('key'), property.node.computed));
  }
  function inspectMember (p) {
    const parent = p.parentPath;
    const writesOnly = parent.isAssignmentExpression({operator: '='}) && parent.node.left === p.node || parent.isUnaryExpression({operator: 'delete'});
    if (!writesOnly && environment(p.get('object'))) add(key(p.get('property'), p.node.computed));
  }
  // A copied, passed or dynamically indexed real environment cannot be
  // certified synthetic. Keep candidate files conservative on unresolved flow.
  function inspectEnvironmentUse (p) {
    if (!environment(p)) return;
    const parent = p.parentPath;
    if (member(parent) && parent.node.object === p.node) {
      if (key(parent.get('property'), parent.node.computed) === null) unknownEnvironmentRead = true;
      return;
    }
    if (parent.isVariableDeclarator() && parent.node.init === p.node &&
        (parent.get('id').isIdentifier() || parent.get('id').isObjectPattern() && !parent.node.id.properties.some(property => property.type === 'RestElement'))) return;
    if (parent.isAssignmentExpression() && parent.node.left === p.node) return;
    if (parent.isAssignmentExpression() && parent.node.right === p.node && parent.get('left').isObjectPattern()) return;
    unknownEnvironmentRead = true;
  }
  babel.traverse(ast, {
    MemberExpression (p) { inspectMember(p); inspectEnvironmentUse(p); },
    OptionalMemberExpression (p) { inspectMember(p); inspectEnvironmentUse(p); },
    ReferencedIdentifier: inspectEnvironmentUse,
    VariableDeclarator (p) { if (environment(p.get('init'))) pattern(p.get('id')); },
    AssignmentExpression (p) { if (environment(p.get('right'))) pattern(p.get('left')); },
    CallExpression (p) {
      const callee = p.get('callee');
      if (callee.isIdentifier({name: 'optInSuite'}) || member(callee) && key(callee.get('property'), callee.node.computed) === 'optInSuite') optIn = true;
      else if (callee.isIdentifier()) {
        const binding = callee.scope.getBinding(callee.node.name);
        if (binding?.path.isVariableDeclarator() && binding.path.get('id').isObjectPattern() &&
            binding.path.get('id.properties').some(property => property.isObjectProperty() &&
              key(property.get('key'), property.node.computed) === 'optInSuite' && property.get('value').isIdentifier({name: callee.node.name}))) optIn = true;
      }
    }
  });
  return { needed: reads.has('NS_TEST_POSTGRES_ADMIN_URI') || optIn && [...reads].some(name => name.startsWith('NS_')) ||
      unknownEnvironmentRead && (/NS_TEST_POSTGRES_ADMIN_URI/.test(text) || optIn && /\bNS_[A-Z0-9_]+\b/.test(text)),
    environmentReads: [...reads].sort(), optIn, unknownEnvironmentRead };
}

// The inventory must name files that exist, in the integration tier, and no
// opt-in test file may be missing from it: a new suite is added here (and to
// the docs table), never silently left out of the corpus.
function checkInventory ({ inventory = INVENTORY, testFiles = tiers.listTestFiles(), tierOf = tiers.tierOf,
  readSource = file => fs.readFileSync(path.join(ROOT, file), 'utf8') } = {}) {
  const problems = [];
  const known = new Set(testFiles);
  const listed = new Set(inventory.map(suite => suite.file));
  for (const suite of inventory) {
    if (!known.has(suite.file)) problems.push(suite.file + ': in the inventory but not a test file');
    else if (!INVENTORY_TIERS.includes(tierOf(suite.file))) problems.push(suite.file + ': in tier ' + tierOf(suite.file) + ', not ' + INVENTORY_TIERS.join(' or '));
  }
  for (const file of known) {
    if (listed.has(file) || file.startsWith('tests/fixtures/')) continue;
    const text = readSource(file);
    // Avoid parsing unrelated files; these names alone never establish a read.
    if (!/NS_TEST_POSTGRES_ADMIN_URI|optInSuite|process/.test(text)) continue;
    try {
      const classified = classifyOptInSource(text);
      if (classified.needed) problems.push(file + ': opt-in test file missing from scripts/test-multitenant.js INVENTORY');
    } catch {
      problems.push(file + ': cannot classify opt-in source; inventory validation refuses a parse failure');
    }
  }
  return problems;
}

function select (only) {
  if (!only.length) return INVENTORY.slice();
  return INVENTORY.filter(suite => only.some(text => suite.file.includes(text)));
}

function list (suites) {
  for (const suite of suites) {
    const flags = Object.entries(suite.flags).map(([k, v]) => k + '=' + v).join(' ') || (suite.shared.includes('postgres') ? '(admin URI only)' : '(none)');
    const provided = suite.shared.length ? suite.shared.join('+') : 'none';
    const own = suite.own.length ? suite.own.join('+') : 'none';
    console.log(suite.file + '\n  flags: ' + flags + '\n  provided by the script: ' + provided +
      '; starts its own: ' + own + '; disabled: ' + suite.gate + (suite.note ? '\n  note: ' + suite.note : ''));
  }
  console.log('# ' + suites.length + ' opt-in suites (' + INVENTORY.length + ' in the inventory); ' +
    suites.filter(s => s.own.length).length + ' start their own containers');
}

async function until (probe, what, ms = 60000) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    try { if (await probe()) return; } catch (error) { last = error; }
    await delay(250);
  }
  throw new Error(what + ' not ready after ' + ms + ' ms' + (last ? ': ' + last.message : ''));
}

function publishedPort (id, port) {
  const line = docker(['port', id, port + '/tcp']).split('\n')[0];
  const value = Number(line.split(':').pop());
  if (!Number.isInteger(value) || value <= 0) throw new Error('docker port ' + id + ' ' + port + ': ' + JSON.stringify(line));
  return value;
}

// Starts a container, records its id and anonymous volume ids, and returns
// the record. Secrets reach docker only through `-e NAME` (value from env).
function start (run, kind, { image, options = [], command = [], env = {} }) {
  const id = docker(['run', '--detach', '--label', LABEL + '=' + run.id, ...options, image, ...command],
    { env: { ...process.env, ...env } });
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('docker run ' + kind + ' returned ' + JSON.stringify(id));
  const volumes = docker(['inspect', '--format', '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', id])
    .split(' ').filter(Boolean);
  const record = { kind, id, volumes, image };
  run.created.push(record);
  log('started ' + kind + ' container ' + id + (volumes.length ? ' with anonymous volumes ' + volumes.join(', ') : ''));
  return record;
}

async function provisionPostgres (run) {
  const password = crypto.randomBytes(24).toString('hex');
  const record = start(run, 'postgres', { image: IMAGES.postgres,
    options: ['--publish', '127.0.0.1::5432', '--env', 'POSTGRES_PASSWORD', '--env', 'POSTGRES_DB'],
    env: { POSTGRES_PASSWORD: password, POSTGRES_DB: POSTGRES_DATABASE } });
  // The container's init pass starts a socket-only server and restarts; wait
  // for the TCP listener and for a real session, the way the fixtures do.
  const port = publishedPort(record.id, 5432);
  const uri = 'postgres://postgres:' + password + '@127.0.0.1:' + port + '/' + POSTGRES_DATABASE;
  await until(() => !dockerFails(['exec', record.id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', POSTGRES_DATABASE]), 'postgres');
  await until(() => reachablePostgres(uri).then(() => true), 'postgres session');
  log('postgres ready on 127.0.0.1:' + port);
  return uri;
}

async function reachablePostgres (uri) {
  const { Client } = require('pg');
  const client = new Client({ connectionString: uri, connectionTimeoutMillis: 3000 });
  try { await client.connect(); await client.query('SELECT 1'); } finally { await client.end().catch(() => {}); }
}

async function reachableMongo (uri) {
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 3000 });
  try { await client.connect(); await client.db().admin().ping(); } finally { await client.close().catch(() => {}); }
}

async function provisionMongo (run) {
  const record = start(run, 'mongo', { image: IMAGES.mongo,
    options: ['--publish', '127.0.0.1::27017', '--ulimit', 'nofile=64000:64000'] });
  const port = publishedPort(record.id, 27017);
  const uri = 'mongodb://127.0.0.1:' + port + '/multitenant_test';
  await until(() => reachableMongo(uri).then(() => true), 'mongo');
  log('mongo ready on 127.0.0.1:' + port);
  return uri;
}

async function provisionVault (run) {
  const token = crypto.randomBytes(32).toString('hex');
  const record = start(run, 'vault', { image: IMAGES.vault,
    options: ['--publish', '127.0.0.1::8200', '--env', 'VAULT_DEV_ROOT_TOKEN_ID'],
    command: ['server', '-dev', '-dev-listen-address=0.0.0.0:8200'], env: { VAULT_DEV_ROOT_TOKEN_ID: token } });
  const port = publishedPort(record.id, 8200);
  const address = 'http://127.0.0.1:' + port;
  await until(async () => {
    const response = await fetch(address + '/v1/sys/health', { signal: AbortSignal.timeout(1000) });
    await response.body.cancel();
    return response.ok;
  }, 'vault');
  log('vault ready on 127.0.0.1:' + port);
  return { address, token };
}

// Removes what this run created, by id, and verifies each container and
// volume is gone. Returns the list of anything still present.
function teardown (run) {
  const remaining = [];
  for (const record of run.created.slice().reverse()) {
    const failed = dockerFails(['rm', '--force', '--volumes', record.id]);
    if (failed && !/No such container/i.test(String(failed.stderr))) log('docker rm ' + record.id + ': ' + String(failed.stderr).trim());
    const present = [];
    if (!dockerFails(['inspect', '--type', 'container', record.id])) present.push('container ' + record.id);
    for (const volume of record.volumes) if (!dockerFails(['volume', 'inspect', volume])) present.push('volume ' + volume);
    remaining.push(...present);
    run.removed.push({ kind: record.kind, id: record.id, volumes: record.volumes, verifiedAbsent: !present.length });
    log('removed ' + record.kind + ' ' + record.id + (present.length ? ', STILL PRESENT: ' + present.join(', ') : ', container and volumes verified absent'));
  }
  return remaining;
}

function mochaArgs (files) {
  const tier = tiers.MAP.tiers[TIER];
  // The tier's first and last files (the shared-database safety gate and its
  // clean-up) guard a database the operator owns; this run's databases are
  // created and destroyed here, so they are not needed.
  const args = ['--fail-zero', '--reporter', './scripts/execution-reporter.js', '--timeout', String(tier.timeout)];
  (tier.require || []).forEach(r => args.push('--require', r));
  if (tier.exit) args.push('--exit');
  return args.concat(files.map(f => './' + f));
}

function runMocha (files, env, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'node_modules/mocha/bin/mocha.js'), ...mochaArgs(files)],
      { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; process.stdout.write(chunk); });
    signal.child = child;
    child.on('error', reject);
    child.on('exit', (code, sig) => {
      // The Spec epilogue: "  N passing (time)", "  N pending", "  N failing".
      const counts = { passing: 0, pending: 0, failing: 0 };
      for (const line of output.split('\n')) {
        const m = /^\s*(\d+) (passing|pending|failing)\b/.exec(line);
        if (m) counts[m[2]] = Number(m[1]);
      }
      resolve({ status: code === null ? 1 : code, signal: sig, ...counts });
    });
  });
}

function recommissionSelection (suites, env, readHead = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()) {
  if (!suites.some(suite => suite.flags?.NS_TENANT_RECOMMISSION_PG_VAULT_TEST === '1')) return null;
  const head = readHead();
  const requested = env.NS_TENANT_RECOMMISSION_SOURCE_COMMIT;
  if (!/^[a-f0-9]{40}$/.test(head) || (requested !== undefined && requested !== head)) {
    throw new Error('RECOMMISSION_SOURCE_COMMIT_MISMATCH');
  }
  return head;
}

async function main (argv) {
  const options = parseArgs(argv);
  if (!options) return usage();
  const problems = checkInventory();
  if (problems.length) {
    problems.forEach(p => log(p));
    return 2;
  }
  const suites = select(options.only);
  if (options.list) { list(suites); return 0; }
  if (!suites.length) {
    log('no suite matches --only ' + options.only.map(o => JSON.stringify(o)).join(' ') + '; nothing ran');
    return 2;
  }
  const recommission = recommissionSelection(suites, process.env);
  if (dockerFails(['version', '--format', '{{.Server.Version}}'])) {
    log('docker is not available; every suite in the corpus needs it');
    return 2;
  }

  const needs = new Set(suites.flatMap(suite => suite.shared));
  const run = { id: crypto.randomBytes(6).toString('hex'), startedAt: new Date().toISOString(), suites: suites.map(s => s.file),
    created: [], removed: [], env: {} };
  const env = { ...process.env, ...parseEnv(fs.readFileSync(ENV_FILE, 'utf8')) };
  // Nothing in this run may reach a MongoDB the caller did not name: the env
  // file's default points at whatever listens on 127.0.0.1:27017.
  delete env.CUSTOMCONNSTR_mongo;
  // The CI jobs run every tier under TZ=UTC; the corpus runs the same way
  // wherever the machine's zone points, so a zone-dependent suite fails
  // the same way locally as it would in CI.
  env.TZ = 'UTC';
  if (recommission) env.NS_TENANT_RECOMMISSION_SOURCE_COMMIT = recommission;
  for (const suite of suites) Object.assign(env, suite.flags);

  const signal = { child: null };
  let interrupted = null;
  const onSignal = name => { interrupted = name; if (signal.child) signal.child.kill('SIGTERM'); };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  let status = 2;
  try {
    if (needs.has('postgres')) {
      if (process.env.NS_TEST_POSTGRES_ADMIN_URI) {
        try { await reachablePostgres(process.env.NS_TEST_POSTGRES_ADMIN_URI); } catch (error) {
          log('NS_TEST_POSTGRES_ADMIN_URI is set but no PostgreSQL session could be opened on it (' + error.message + '); nothing ran');
          return 2;
        }
        run.env.NS_TEST_POSTGRES_ADMIN_URI = 'caller-provided';
        log('using the caller\'s NS_TEST_POSTGRES_ADMIN_URI (no PostgreSQL container started)');
      } else {
        env.NS_TEST_POSTGRES_ADMIN_URI = await provisionPostgres(run);
        run.env.NS_TEST_POSTGRES_ADMIN_URI = 'disposable';
      }
    }
    if (needs.has('mongo')) {
      if (process.env.CUSTOMCONNSTR_mongo) {
        try { await reachableMongo(process.env.CUSTOMCONNSTR_mongo); } catch (error) {
          log('CUSTOMCONNSTR_mongo is set but no MongoDB answered on it (' + error.message + '); nothing ran');
          return 2;
        }
        env.CUSTOMCONNSTR_mongo = process.env.CUSTOMCONNSTR_mongo;
        run.env.CUSTOMCONNSTR_mongo = 'caller-provided';
        log('using the caller\'s CUSTOMCONNSTR_mongo (no MongoDB container started)');
      } else {
        env.CUSTOMCONNSTR_mongo = await provisionMongo(run);
        run.env.CUSTOMCONNSTR_mongo = 'disposable';
        if (!env.NS_TEST_MONGO_ADMIN_URI) env.NS_TEST_MONGO_ADMIN_URI = env.CUSTOMCONNSTR_mongo;
      }
    }
    if (needs.has('vault')) {
      const vault = await provisionVault(run);
      for (const suite of suites) {
        if (!suite.vaultEnv) continue;
        env[suite.vaultEnv.address] = vault.address;
        env[suite.vaultEnv.token] = vault.token;
        run.env[suite.vaultEnv.address] = 'disposable';
      }
    }
    if (interrupted) throw new Error('interrupted by ' + interrupted + ' during provisioning');

    log('running ' + suites.length + ' suites with ' + Object.keys(env).filter(k => /^NS_/.test(k)).sort().join(' '));
    const result = await runMocha(suites.map(s => s.file), env, signal);
    run.result = result;
    if (interrupted) {
      log('interrupted by ' + interrupted);
      status = 1;
    } else if (result.status !== 0) {
      log('mocha exited ' + result.status + ' (' + result.passing + ' passing, ' + result.pending + ' pending, ' + result.failing + ' failing)');
      status = 1;
    } else if (!result.passing) {
      log('zero tests passed (' + result.pending + ' pending); a run that executes nothing is not green');
      status = 1;
    } else {
      log(result.passing + ' passing, ' + result.pending + ' pending, ' + result.failing + ' failing');
      status = 0;
    }
  } catch (error) {
    log(error.message);
    status = 2;
  } finally {
    const remaining = teardown(run);
    run.finishedAt = new Date().toISOString();
    run.remaining = remaining;
    if (remaining.length) {
      log('teardown could not verify absence of: ' + remaining.join(', ') + ' (docker ps -a --filter label=' + LABEL + '=' + run.id + ')');
      if (status === 0) status = 1;
    } else if (run.created.length) {
      log('every container and volume this run created is verified absent');
    }
    if (options.record) {
      fs.writeFileSync(options.record, JSON.stringify({ ...run, status }, null, 2) + '\n');
      log('run record written to ' + options.record);
    }
  }
  return status;
}

module.exports = { INVENTORY, checkInventory, classifyOptInSource, select, mochaArgs, recommissionSelection };

if (require.main === module) {
  main(process.argv.slice(2)).then(status => { process.exitCode = status; }, error => {
    log(error.stack || error.message);
    process.exitCode = 2;
  });
}
