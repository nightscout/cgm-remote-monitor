'use strict';

// Source census and explicit deployment admission. Discover reviewed JSON inputs,
// never database schemas or executable runtime modules. Unknown candidates refuse.
const fs = require('node:fs');
const path = require('node:path');
const common = require('./common');
const lifecycle = require('../tenant-lifecycle');
const { validateCatalogue } = require('../migrations/catalogue');
const insertionInventory = require('../tenant-lifecycle/insertion-inventory');
const { refuse } = common;
const ROOT = path.resolve(__dirname, '../..');
const ALTERNATIVES = Object.freeze({
  profile: 'migrations/candidates/postgres-profile-socket-order-v1.json',
  treatments: 'migrations/candidates/postgres-treatments-socket-order-v1.json',
  devicestatus: 'migrations/candidates/postgres-devicestatus-socket-order-v1.json'
});

const LEAN = Object.freeze({
  entries: 'migrations/candidates/postgres-entries-lean-v1.json',
  treatments: 'migrations/candidates/postgres-treatments-lean-v1.json',
  storage_keys: 'migrations/candidates/postgres-lean-storage-keys-v1.json'
});

// Tenant checkpoint alternatives stay inside tenant artifacts and restore.
// Every typed representation is explicitly selected and pinned as a whole.
const CHECKPOINT_ALTERNATIVES = Object.freeze({
  'migrations/candidates/postgres-evaluator-work-v2.json': '91199b444bc8f9edb09b2e5dddb40316bf49de7035bb50692344529b9968c7d9',
  'migrations/candidates/postgres-realtime-output-v2.json': '1f7eb7fc49629904cee968bfd61c8f3b6175c7d13a81f20ca24225f962e05bc2'
});

// Reviewed deployment-operational catalogues are outside clinical tenant
// artifacts/export/erase/restore. Tenant-keyed public metadata and retained
// operator audit still count as dependencies; this is not an absence waiver. Each is pinned by its exact
// digest; a changed or unpinned operational catalogue still refuses.
const OPERATIONAL = Object.freeze({
  // Fixed-pool mutation successor: global membership and desired configuration,
  // under the same operational ownership as the original pool catalogue.
  'migrations/candidates/postgres-pool-mutation-v1.json': '307b9016d350256f53b516aacc7dbb7f5eb59591d72a459604d2142e61549026',
  // Recognize the retired audit catalogue in older source archives during upgrade.
  'lib/tenant-registry/ensure-candidate.json': '2635e8c74555961561fd196304d1d0283658187c308aa96233b5b397ff9401c4',
  'lib/pool-membership/postgres-candidate.json': '08f21d64ca9bb65328029b0b43077f1bf65c446a2c9f85a75ec71bd72583d60f',
  // The tenant registry (decision tenant-registry): deployment configuration
  // (tenants, hosts, public verification keys), never restored with a tenant.
  'lib/tenant-registry/postgres-candidate.json': 'ee9bd139e9ac3147dc9c9c7f8811c94a7a30873f19a52d819335fb2306fede98',
  // The legacy move record (LMOVE-CONTROLLER): the controller's migration state and
  // route generations in the admin namespace, never restored with a tenant.
  'lib/legacy-move/postgres-candidate.json': '0f390df253df50877c6e87561152db42fd83c6235b2d69e980c7e2920399dccb'
});

function discoverCatalogues (root = ROOT) {
  const found = [];
  function visit (relative) {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Explicit reviewed local source root, read-only census.
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const file = path.posix.join(relative, entry.name);
      if (entry.isSymbolicLink()) throw refuse('OPERATIONS_CENSUS_SYMLINK', file);
      if (entry.isDirectory()) visit(file);
      else if (entry.name.endsWith('.json')) {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- Candidate path enumerated under the reviewed local source root.
        const candidate = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
        if (candidate && Object.hasOwn(candidate, 'migrations')) {
          validateCatalogue(candidate);
          found.push({ file, candidate });
        }
      }
    }
  }
  visit('lib');
  visit('migrations/candidates');
  return found.sort((a, b) => a.file.localeCompare(b.file));
}

function createdTables (candidate) {
  const tables = [];
  for (const migration of validateCatalogue(candidate)) {
    if (['clinical-storage-size-v1', 'clinical-storage-size-removal-v1', 'identifier-array-index-v1'].includes(migration.operation?.kind)) {
      // This projection alters an already inventoried clinical table; it creates
      // no new tenant table and cannot name an absent/unrelated target.
      if(!tables.includes(migration.operation.domain))throw refuse('OPERATIONS_CENSUS_DDL_UNSUPPORTED',migration.name);
      continue;
    }
    if (migration.operation?.kind === 'lean-clinical-v1') {
      tables.push(migration.operation.domain + '_rows');
      continue;
    }
    if (migration.operation) {
      const ordered = require('../migrations/catalogue').operationTables(migration);
      if (!ordered.length) continue;
      if (!tables.includes(ordered[1]) || tables.includes(ordered[0])) throw refuse('OPERATIONS_CENSUS_DDL_UNSUPPORTED', migration.name);
      tables.unshift(ordered[0]);
      continue;
    }
    for (const sql of migration.up) {
      if (!/\bCREATE\s+TABLE\b/i.test(sql)) continue;
      const match = /^\s*CREATE TABLE (?:IF NOT EXISTS )?"?([a-z][a-z0-9_]+)"?\s*\(([\s\S]*)\)\s*$/i.exec(sql);
      const inherited = match && /^\s*LIKE "?([a-z][a-z0-9_]+)"? INCLUDING CONSTRAINTS(?:,|\s*$)/i.exec(match[2]);
      if (!match || (!/\btenant_id\s+uuid\b/i.test(match[2]) && !(inherited && tables.includes(inherited[1])))) {
        throw refuse('OPERATIONS_CENSUS_DDL_UNSUPPORTED', migration.name);
      }
      if (tables.includes(match[1])) throw refuse('OPERATIONS_CENSUS_TABLE_DUPLICATE', match[1]);
      tables.push(match[1]);
    }
  }
  return tables;
}

// selection: kind -> reviewed candidate path (e.g. optional socket-order successor).
// extensions: [{ kind, candidatePath, tables, secrets? }], explicit and ordered.
// Every newly discovered candidate must enter this admission or an existing
// declared alternative family. No wildcard schema/table selection is accepted.
function deploymentAdmission ({ root = ROOT, namespaces, selection = {}, extensions = [], instances = [], intakeProfile, nativeSelection, predecessorProfile, notificationBindings = [] } = {}) {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) throw refuse('OPERATIONS_CENSUS_SELECTION_INVALID');
  const discovered = discoverCatalogues(root);
  const byPath = new Map(discovered.map(entry => [entry.file, entry.candidate]));
  const profileOrder = byPath.get(ALTERNATIVES.profile);
  // Keep the historical profile catalogue readable and admit the exact new
  // candidate whose identity constraint also accepts migrated numeric IDs.
  if (profileOrder && ![
    '599f4e52c77d4d0ed2b444ab850154444751d66f458d4ea8ae2fab3677d5781d',
    'ee63d404dfaa4b14be7680029e1d5e61f1690a880f824f78cc5a8bb4edd64e4c'
  ].includes(common.sha256(common.canonical(profileOrder))) &&
      common.sha256(common.canonical(profileOrder.migrations.filter(migration => !migration.operation))) !== 'b38072fa6855b3e931feabe30d5a091fcd4aebeb9ad5fde9400b482505fd5d9d') {
    throw refuse('OPERATIONS_CENSUS_ALTERNATIVE_CHANGED', ALTERNATIVES.profile);
  }
  for (const [file, digest] of Object.entries(CHECKPOINT_ALTERNATIVES)) {
    if (byPath.has(file) && common.sha256(common.canonical(byPath.get(file))) !== digest) throw refuse('OPERATIONS_CENSUS_ALTERNATIVE_CHANGED', file);
  }
  const hasKeys = Object.hasOwn(namespaces || {}, 'storageKeys');
  if (!hasKeys && Object.entries(LEAN).some(([kind, file]) => selection[kind] === file)) throw refuse('OPERATIONS_STORAGE_KEYS_REQUIRED');
  for (const [kind, file] of Object.entries(LEAN)) {
    const candidate = byPath.get(file);
    if (hasKeys && (!candidate || (Object.hasOwn(selection, kind) && selection[kind] !== file))) {
      throw refuse('OPERATIONS_CENSUS_SELECTION_INVALID', kind);
    }
    if (!candidate) continue; // Older source archives predate these alternatives.
    const reviewed = kind === 'storage_keys'
      ? common.sha256(common.canonical(candidate)) === '012ffd036d51ee4169575639a49a33b2b7befd52b7e963853fb68015cbba3b32'
      : candidate.migrations.length === 1 && candidate.migrations[0].operation?.kind === 'lean-clinical-v1' &&
        candidate.migrations[0].operation.domain === kind; // discoverCatalogues validated the reviewed SQL.
    if (!reviewed) throw refuse('OPERATIONS_CENSUS_ALTERNATIVE_CHANGED', file);
  }
  const familyOptions = (kind, base) => [base, ...[
    ...(ALTERNATIVES[kind] ? [ALTERNATIVES[kind]] : []),
    ...(['entries','treatments'].includes(kind) && byPath.has(LEAN[kind]) ? [LEAN[kind]] : []),
    ...(kind === 'checkpoint' ? Object.keys(CHECKPOINT_ALTERNATIVES) : [])
  ].filter(file => path.resolve(root) === ROOT || byPath.has(file))];
  const known = new Set();
  const home = path.resolve(root) === ROOT ? discovered : discoverCatalogues(ROOT);
  const descriptors = lifecycle.admittedCatalogue().map(entry => {
    const matching = home.filter(item => common.canonical(item.candidate) === common.canonical(entry.candidate));
    if (matching.length !== 1) throw refuse('OPERATIONS_CENSUS_SOURCE_MISMATCH', entry.kind);
    const file = matching[0].file;
    if (!byPath.has(file)) throw refuse('OPERATIONS_CENSUS_SOURCE_MISMATCH', file);
    // The old source archive may contain an older version of the same reviewed
    // family. Census that archive's exact SQL, never substitute target DDL.
    const tables = path.resolve(root) === ROOT ? entry.tables : createdTables(byPath.get(file));
    return { ...entry, tables, candidatePath: file };
  });
  descriptors.push({ kind: 'lifecycle', candidatePath: 'lib/tenant-lifecycle/postgres-candidate.json', tables: createdTables(byPath.get('lib/tenant-lifecycle/postgres-candidate.json')), secrets: [] });
  if (!Array.isArray(extensions)) throw refuse('OPERATIONS_CENSUS_EXTENSION_INVALID');
  for (const extension of extensions) {
    if (!extension || typeof extension.candidateDigest !== 'string' || !common.DIGEST.test(extension.candidateDigest)) throw refuse('OPERATIONS_CENSUS_EXTENSION_INVALID');
    const candidate = byPath.get(extension.candidatePath);
    if (candidate && common.sha256(common.canonical(candidate)) !== extension.candidateDigest) {
      throw refuse('OPERATIONS_CENSUS_EXTENSION_CHANGED', extension.candidatePath);
    }
  }
  descriptors.push(...extensions);
  if (extensions.some(entry => entry.kind === 'storage_keys')) throw refuse('OPERATIONS_CENSUS_EXTENSION_INVALID', 'storage_keys');
  if (hasKeys) descriptors.unshift({ kind: 'storage_keys', candidatePath: LEAN.storage_keys, tables: ['storage_tenant_keys','storage_labels'] });
  else if (byPath.has(LEAN.storage_keys)) known.add(LEAN.storage_keys);
  const kinds = new Set();
  let catalogues = descriptors.map(entry => {
    if (!entry || typeof entry.kind !== 'string' || kinds.has(entry.kind)) throw refuse('OPERATIONS_CENSUS_EXTENSION_INVALID');
    kinds.add(entry.kind);
    const options = familyOptions(entry.kind, entry.candidatePath);
    for (const file of options) {
      if (!byPath.has(file)) throw refuse('OPERATIONS_CENSUS_SOURCE_MISMATCH', file);
      if (known.has(file)) throw refuse('OPERATIONS_CENSUS_EXTENSION_INVALID', file);
      known.add(file);
    }
    const selected = hasKeys && Object.hasOwn(LEAN, entry.kind) ? LEAN[entry.kind] : selection[entry.kind] || entry.candidatePath;
    if (!options.includes(selected)) throw refuse('OPERATIONS_CENSUS_SELECTION_INVALID', entry.kind);
    const candidate = byPath.get(selected);
    const tables = createdTables(candidate);
    const leanDomain = hasKeys && ['entries','treatments'].includes(entry.kind);
    const expectedTables = leanDomain ? [entry.kind + '_rows'] : Array.isArray(entry.tables) ? insertionInventory.tableOrder(entry.kind, candidate, entry.tables) : null;
    if (!expectedTables || common.canonical(tables) !== common.canonical(expectedTables)) {
      throw refuse('OPERATIONS_CENSUS_TABLES_MISMATCH', entry.kind);
    }
    return { kind: entry.kind, namespace: entry.kind === 'storage_keys' ? namespaces.storageKeys : namespaces && namespaces[entry.kind], catalogue: candidate,
      ...(leanDomain || (hasKeys && require('../storage/devicestatus-sealing').selected(candidate)) ? { storageKeysNamespace: namespaces.storageKeys } : {}),
      tables: expectedTables, secrets: entry.secrets || [], candidatePath: selected, sourceCommit: entry.sourceCommit || null };
  });
  const operational = new Set();
  for (const entry of discovered) {
    if (known.has(entry.file) || !Object.hasOwn(OPERATIONAL, entry.file)) continue;
    if (common.sha256(common.canonical(entry.candidate)) !== OPERATIONAL[entry.file]) throw refuse('OPERATIONS_CENSUS_OPERATIONAL_CHANGED', entry.file);
    operational.add(entry.file);
  }
  for (const entry of discovered) if (!known.has(entry.file) && !operational.has(entry.file)) throw refuse('OPERATIONS_CATALOGUE_UNADMITTED', entry.file);
  // A reviewed family can have distinct physical instances. Keep their artifact
  // keys and namespaces separate; never share a checkpoint between consumers.
  // Only the actual joined checkpoint duplication is admitted by this boundary.
  if (!Array.isArray(instances)) throw refuse('OPERATIONS_CENSUS_INSTANCE_INVALID');
  for (const instance of instances) {
    if (!instance || Object.keys(instance).length !== 2 || !Object.hasOwn(instance, 'kind') || !Object.hasOwn(instance, 'of') || instance.of !== 'checkpoint' ||
        typeof instance.kind !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(instance.kind) || kinds.has(instance.kind)) {
      throw refuse('OPERATIONS_CENSUS_INSTANCE_INVALID');
    }
    const source = catalogues.find(entry => entry.kind === instance.of);
    if (!source) throw refuse('OPERATIONS_CENSUS_INSTANCE_INVALID');
    const base = descriptors.find(entry => entry.kind === instance.of).candidatePath;
    const selected = selection[instance.kind] || base;
    if (!familyOptions(instance.of, base).includes(selected)) throw refuse('OPERATIONS_CENSUS_SELECTION_INVALID', instance.kind);
    const candidate = byPath.get(selected);
    if (!candidate || common.canonical(createdTables(candidate)) !== common.canonical(source.tables)) throw refuse('OPERATIONS_CENSUS_TABLES_MISMATCH', instance.kind);
    kinds.add(instance.kind);
    catalogues.push({ ...source, kind: instance.kind, namespace: namespaces && namespaces[instance.kind],
      catalogue: candidate, candidatePath: selected, tables: source.tables.slice(), secrets: source.secrets.slice(), instanceOf: instance.of });
  }
  for (const kind of Object.keys(selection)) if (!kinds.has(kind)) throw refuse('OPERATIONS_CENSUS_SELECTION_INVALID', kind);
  for (const key of Object.keys(namespaces || {})) {
    if (key === 'storage_keys' || (!kinds.has(key) && key !== 'storageKeys')) throw refuse('OPERATIONS_CENSUS_NAMESPACE_UNADMITTED', key);
  }
  if (intakeProfile !== undefined || nativeSelection !== undefined) {
    if (path.resolve(root) !== ROOT) throw refuse('OPERATIONS_SELECTED_SOURCE_REQUIRED');
    catalogues = require('./selected-platform').compose(catalogues, { intakeProfile, nativeSelection, predecessorProfile, notificationBindings });
  }
  const steps = common.plan(catalogues);
  const census = {
    candidates: discovered.map(entry => ({ file: entry.file, digest: common.sha256(common.canonical(entry.candidate)),
      disposition: catalogues.some(item => item.candidatePath === entry.file) ? 'selected'
        : operational.has(entry.file) ? 'operational, no tenant data' : 'reviewed alternative' })),
    selected: steps.map((step, index) => ({ kind: step.kind, namespace: step.namespace, candidatePath: catalogues[index].candidatePath,
      ...(step.storageKeysNamespace ? { storageKeysNamespace: step.storageKeysNamespace } : {}),
      catalogueChecksum: step.catalogueChecksum, candidateDigest: common.sha256(common.canonical(catalogues[index].catalogue)),
      admissionSourceCommit: catalogues[index].sourceCommit, sourceConstruction: catalogues[index].sourceConstruction || null,
      sourceProfileDigest: catalogues[index].sourceProfileDigest || null, instanceOf: catalogues[index].instanceOf || null, tables: step.tables.slice() })),
    tables: steps.reduce((count, step) => count + step.tables.length, 0)
  };
  // Lifecycle retains its separate deletion ledger; ordinary tenant artifacts
  // exclude that ledger. Deployment backup includes it explicitly above.
  const tenantCatalogues = catalogues.filter(entry => entry.kind !== 'lifecycle' && entry.kind !== 'storage_keys').map(entry => ({
    kind: entry.kind, candidate: entry.catalogue, tables: entry.storageKeysNamespace ? [entry.kind] : entry.tables, secrets: entry.secrets,
    ...(entry.infrastructure ? { infrastructure: entry.infrastructure } : {})
  }));
  const admissionCheck = ({ catalogues: requested, namespaces: currentNamespaces }) => {
    if (hasKeys && currentNamespaces?.storageKeys !== namespaces.storageKeys) throw refuse('OPERATIONS_STORAGE_KEYS_BINDING');
    const fresh = deploymentAdmission({ root, namespaces: { ...namespaces, ...currentNamespaces }, selection, extensions, instances, intakeProfile, nativeSelection, predecessorProfile, notificationBindings });
    const described = entries => entries.map(entry => ({ kind: entry.kind, tables: entry.tables, candidate: entry.candidate }));
    if (common.canonical(described(requested)) !== common.canonical(described(fresh.lifecycle.CATALOGUE))) throw refuse('OPERATIONS_CENSUS_LIFECYCLE_INCOMPLETE');
  };
  return { catalogues, census, lifecycle: lifecycle.createLifecycle({ catalogues: tenantCatalogues, admissionCheck, intakeProfile, nativeSelection, predecessorProfile, notificationBindings }) };
}

module.exports = { discoverCatalogues, createdTables, deploymentAdmission, OPERATIONAL };
