'use strict';

// The tenant registry (decision tenant-registry), PostgreSQL adapter.
//
// Host lookup happens before a tenant is known, so it is read only through the
// narrow SECURITY DEFINER function `tenant_registry_lookup(host)`, which
// maps one exact host to its tenant id, state and the name's kind and nothing else. The
// aggregate revision (`tenant_registry_revision()`) is the stage-1 change
// signal. On a revision change, a second statement using
// `tenant_registry_changed(after, candidates)` names which of the caller's own
// cached tenants changed since `after` (a row trigger stamps every registry,
// host and key change with its revision), so a revision invalidates only the
// tenants it addresses and never discloses another tenant. The check reads
// only the rows stamped after `after`, through the revision index. Realtime and the
// evaluator enumerate active tenant ids, without hosts, through
// `tenant_registry_tenants(after, page)`. The functions follow decision
// change-stamp-definer-function: owned by the NOLOGIN owner, search_path pinned
// and EXECUTE granted only to the group roles named in the baseline
// (migrations/postgres/0007_lifecycle_registry.sql, 0008_grants.sql).
//
// Per-tenant attributes (signing version, public verification keys) live in
// tables under per-tenant RLS and are read with that tenant bound
// (connection.scanTenants), never through a definer function.
const { SCHEMA } = require('../migrations/postgres-check');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const refuse = code => Object.assign(new Error(code), { code });
// The tenant id a TRUNCATE stamps: every cached answer is stale.
const EVERY_TENANT = '00000000-0000-0000-0000-000000000000';
const KINDS = Object.freeze(['alias', 'internal']);
const MAX_PAGE = 10000;

function create ({ connection }) {
  if (typeof connection?.readOnly !== 'function' || typeof connection.scanTenants !== 'function') {
    throw new TypeError('Tenant registry reader requires a connection');
  }
  const ns = SCHEMA;
  const REVISION_TEXT = ns + '.tenant_registry_revision()::text AS revision';
  const LOOKUP = 'SELECT l.tenant_id::text AS tenant, l.state, l.kind FROM ' + ns + '.tenant_registry_lookup($1) l';
  const REVISION = 'SELECT ' + REVISION_TEXT;
  const PAGE = 'SELECT f.revision, t.tenant_id::text AS tenant FROM (SELECT ' + REVISION_TEXT + ') f' +
    ' LEFT JOIN LATERAL ' + ns + '.tenant_registry_tenants($1::uuid, $2::integer) t ON true ORDER BY t.tenant_id';
  // The revision and the changed candidates come from one statement snapshot
  // (both functions are STABLE).
  const CHANGED = 'SELECT f.revision, c.tenant_id::text AS tenant FROM (SELECT ' + REVISION_TEXT + ') f' +
    ' LEFT JOIN LATERAL ' + ns + '.tenant_registry_changed($1::bigint, $2::uuid[]) c ON true';
  const ENTRY = 'SELECT r.state, r.signing_version, COALESCE((SELECT json_agg(json_build_object(\'purpose\', k.purpose, \'kid\', k.kid, \'publicKey\', k.public_key) ORDER BY k.purpose, k.kid)' +
    ' FROM ' + ns + '.tenant_registry_keys k), \'[]\'::json) AS keys FROM ' + ns + '.tenant_registry r';
  const counters = { lookups: 0, revisions: 0, pages: 0, entries: 0, refusals: 0 };
  // An answer of another shape than the functions return is refused.
  const unsafe = () => { counters.refusals++; return refuse('TENANT_REGISTRY_FUNCTION_UNSAFE'); };
  const call = (text, values) => connection.readOnly(text, values);
  return Object.freeze({
    // One exact host, of any kind -> { tenant, state, kind } or null.
    async lookup (host) {
      if (typeof host !== 'string' || !host || host.length > 259) throw new TypeError('Registry lookup requires a host');
      counters.lookups++;
      const result = await call(LOOKUP, [host]);
      const rows = result.rows.filter(row => row.tenant !== null);
      if (rows.length > 1 || rows.some(row => !UUID.test(row.tenant) || !['active', 'removed'].includes(row.state) || !KINDS.includes(row.kind))) throw unsafe();
      return rows.length ? Object.freeze({ tenant: rows[0].tenant, state: rows[0].state, kind: rows[0].kind }) : null;
    },
    // The aggregate revision, a decimal string.
    async revision () {
      counters.revisions++;
      const revision = (await call(REVISION, [])).rows[0]?.revision;
      if (typeof revision !== 'string' || !/^[0-9]{1,19}$/.test(revision)) throw unsafe();
      return revision;
    },
    // One page of active tenant ids after `after` (exclusive), with the revision
    // read in the same statement.
    async page (after = null, size = 1000) {
      if ((after !== null && !UUID.test(after)) || !Number.isSafeInteger(size) || size < 1 || size > MAX_PAGE) throw new TypeError('Registry page requires a cursor and a bounded size');
      counters.pages++;
      const result = await call(PAGE, [after, size]);
      const revision = result.rows[0]?.revision;
      if (typeof revision !== 'string' || !/^[0-9]{1,19}$/.test(revision)) throw unsafe();
      const tenants = result.rows.filter(row => row.tenant !== null).map(row => row.tenant);
      if (tenants.length > size || tenants.some(tenant => !UUID.test(tenant))) throw unsafe();
      return Object.freeze({ revision, tenants: Object.freeze(tenants) });
    },
    // The aggregate revision and which of `tenants` (the caller's cached ids)
    // changed after revision `after`, from one snapshot. `changed` is null
    // when a TRUNCATE made every cached answer stale.
    async changed (after, tenants) {
      if (typeof after !== 'string' || !/^[0-9]{1,19}$/.test(after) || !Array.isArray(tenants) || tenants.some(tenant => typeof tenant !== 'string' || !UUID.test(tenant))) {
        throw new TypeError('Registry change check requires a revision and canonical tenants');
      }
      counters.revisions++;
      const result = await call(CHANGED, [after, tenants]);
      const revision = result.rows[0]?.revision;
      if (typeof revision !== 'string' || !/^[0-9]{1,19}$/.test(revision)) throw unsafe();
      const changed = result.rows.filter(row => row.tenant !== null).map(row => row.tenant);
      if (changed.some(tenant => !UUID.test(tenant))) throw unsafe();
      return Object.freeze({ revision, changed: changed.includes(EVERY_TENANT) ? null : Object.freeze(changed) });
    },
    // Every active tenant id, paged; restarts (bounded) when the revision moves
    // between pages so the set belongs to one revision.
    async enumerate ({ pageSize = 1000, maxRestarts = 3 } = {}) {
      for (let attempt = 0; attempt <= maxRestarts; attempt++) {
        const tenants = []; let revision = null, after = null, moved = false;
        for (;;) {
          const page = await this.page(after, pageSize);
          if (revision === null) revision = page.revision;
          else if (page.revision !== revision) { moved = true; break; }
          tenants.push(...page.tenants);
          if (page.tenants.length < pageSize) break;
          after = page.tenants.at(-1);
        }
        if (!moved) return Object.freeze({ revision, tenants: Object.freeze(tenants) });
      }
      throw refuse('TENANT_REGISTRY_ENUMERATION_UNSETTLED');
    },
    // A reverse alias is private to the already bound tenant, never a roster.
    async alias (tenant) {
      if (typeof tenant !== 'string' || !UUID.test(tenant)) throw new TypeError('Registry alias requires a canonical tenant');
      return connection.withTenant(tenant, async () => {
      const result = (await connection.query('SELECT ' + ns + '.tenant_registry_alias($1::uuid) AS host', [tenant])).rows;
      if (result?.length !== 1) throw unsafe();
      const host = result[0].host;
      if (host !== null && (typeof host !== 'string' || !/^[a-z0-9.-]{1,253}$/.test(host))) throw unsafe();
      return host;
      });
    },
    // Per-tenant attributes read under the tenant's own RLS binding.
    async entry (tenant) {
      if (typeof tenant !== 'string' || !UUID.test(tenant)) throw new TypeError('Registry entry requires a canonical tenant');
      counters.entries++;
      const rows = (await connection.scanTenants([tenant], ENTRY)).get(tenant) || [];
      if (rows.length > 1) throw unsafe();
      if (!rows.length) return null;
      const row = rows[0];
      if (!['active', 'removed'].includes(row.state) || !Number.isSafeInteger(row.signing_version) || row.signing_version < 1 || !Array.isArray(row.keys)) throw unsafe();
      return Object.freeze({ tenant, state: row.state, signingVersion: row.signing_version,
        keys: Object.freeze(row.keys.map(key => Object.freeze({ purpose: key.purpose, kid: key.kid, publicKey: key.publicKey }))) });
    },
    stats: () => Object.freeze({ ...counters })
  });
}

module.exports = { create, KINDS, MAX_PAGE };
