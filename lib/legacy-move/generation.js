'use strict';

// The load step's generation advance (roadmap 4.10, loader rulings): after the
// loader has written a tenant's rows, the restore maintenance window
// (lib/tenant-lifecycle/maintenance-window.js, protocol in
// maintenance-window.md) suspends the tenant's restore window, which advances
// its generation, drains the tenant's open transactions and activates it
// again with the archive's digest. Serving roles notice the new generation on
// their next admission and rebuild tenant-local state from the loaded rows
// (generation-scope.js).
//
// The window's phase is tenant_lifecycle_windows.phase, the restore window. It
// is not the tenant's business activity (tenant_activity: active, paused,
// suspended), which migration never touches (section 4.7). The loader writes
// the rows before this call under its own tenant fence; the window here only
// makes them the current generation, so its callback replaces nothing.
//
// The identity needs maintenance-window operatorGrants() on the control
// namespace. It needs no per-tenant authority row: on the native catalogue a
// tenant is refused only when it holds an inactive row for this role, a
// revocation (C6(5), 2026-12-01; maintenance-window.md, "Interface and authority").
// On the native catalogue the window is admitted only with the deployment's
// native selection (`nativeSelection`) and the migration grants
// (operatorGrants with `recommission: false`, C6(3)).
const { Pool } = require('pg');
const maintenance = require('../tenant-lifecycle/maintenance-window');
const { lockKey } = require('../tenant-registry/rules');

const MODE = 'legacy-move-load';

function create ({ connectionString, namespace, drainTimeoutMs = 30000, pending, nativeSelection, pool: given }) {
  const pool = given || new Pool({ connectionString, max: 2, application_name: 'nightscout-admin-migration-generation' });
  return Object.freeze({
    async advance (tenant, { artifactDigest }) {
      const window = maintenance.create({ namespace, pool, locks: [{ tenant, key: lockKey(tenant) }], drainTimeoutMs, ...(nativeSelection ? { nativeSelection } : {}), ...(pending ? { pending } : {}) });
      try {
        const done = await window.withRestore(tenant, { artifactDigest }, async () => ({ mode: MODE }));
        return { generation: done.generation, state: done.state };
      } finally { await window.close(); }
    },
    close: () => given ? Promise.resolve() : pool.end()
  });
}

module.exports = { create, MODE };
