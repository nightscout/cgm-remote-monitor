'use strict';

// Durable tenant activity flags (pause/suspend) with an append-only audit
// (migrations/postgres/0004_control.sql; privileges in 0008_grants.sql).
// Capabilities, each a separate database identity:
//   reader    SELECT tenant_activity only (evaluator, consumers, connectors)
//   owner     SELECT; UPDATE(version, paused) only; INSERT audit. It cannot
//             write `suspended`: the column grant, not only this module,
//             keeps an owner from suspending or unsuspending.
//   operator  provisions rows and may set both flags. The deployment admin
//             login reaches it as `role` (nightscout_operator: the admin login
//             may SET ROLE to it and inherits none of its privileges), as the
//             tenant deletion does (lib/tenant-lifecycle/deletion.js).
// Rows live under tenant RLS; every call binds the tenant it acts on.
const connect = require('../storage/postgres-connection');
const scope = require('../storage/tenant-scope');
const policy = require('./policy');
const { SCHEMA } = require('../migrations/postgres-check');
const ACTOR = /^[a-zA-Z0-9_-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const METADATA_TENANT = '00000000-0000-0000-0000-000000000000';
const refuse = code => Object.assign(new Error(code), { code });
const KNOWN = new Set(['ACTIVITY_FORBIDDEN', 'ACTIVITY_SUSPENDED', 'ACTIVITY_VERB_INVALID', 'ACTIVITY_NOT_PROVISIONED',
  'ACTIVITY_VERSION_CONFLICT', 'ACTIVITY_TENANT_DELETED']);
// Deletion ceremony phases from confirmation on (lib/tenant-lifecycle/deletion.js).
const CONFIRMED = ['confirmed', 'executing', 'executed'];

const ROLE = /^[a-z][a-z0-9_]{0,62}$/;

async function create ({ connectionString, connection: suppliedConnection, capability, applicationName = 'nightscout-tenant-activity', pending, role } = {}) {
  // Writer-driven input (lib/writer-driven): {table, consumer, hint}. A pause or
  // resume marks the evaluator work row pending (source activity) in its own
  // transaction; after COMMIT a disposable hint wakes the owning evaluator.
  if (pending !== undefined && (capability === 'reader' || !pending || typeof pending.table !== 'string' || typeof pending.consumer !== 'string' ||
      (pending.hint !== undefined && typeof pending.hint !== 'function'))) throw new TypeError('Explicit evaluator pending binding required');
  if (scope.getTenancyMode() !== 'multi' || !['reader', 'owner', 'operator'].includes(capability)) {
    throw new TypeError('Activity store requires multi mode and a capability');
  }
  if (suppliedConnection && (capability !== 'reader' || connectionString !== undefined ||
      ['withTenant', 'query'].some(key => typeof suppliedConnection[key] !== 'function'))) {
    throw new TypeError('Only an explicit reader may borrow its owning connection');
  }
  if (role !== undefined && (capability !== 'operator' || suppliedConnection || typeof role !== 'string' || !ROLE.test(role))) {
    throw new TypeError('Only an operator store may run as a named role');
  }
  const connection = suppliedConnection || await connect({ connectionString, max: 2, connectionTimeoutMillis: 5000,
    statement_timeout: 5000, query_timeout: 5000, application_name: applicationName, ...(role ? { options: '-c jit=off -c role=' + role } : {}) });
  const table = SCHEMA + '.tenant_activity', audit = SCHEMA + '.tenant_activity_audit';
  // The login and the control ledger are each caller's start check (contracts C6(1)).
  const tenantOf = tenant => {
    if (typeof tenant !== 'string' || !UUID.test(tenant) || tenant === METADATA_TENANT) throw new TypeError('Canonical activity tenant required');
    return tenant;
  };
  const shape = (tenant, row) => row ? Object.freeze({ tenant, version: Number(row.version), paused: row.paused,
    suspended: row.suspended, state: policy.stateOf(row) }) : null;
  async function read (tenant) {
    tenantOf(tenant);
    try {
      return await connection.withTenant(tenant, async () =>
        shape(tenant, (await connection.query('SELECT version::text,paused,suspended FROM ' + table + ' WHERE tenant_id=$1', [tenant])).rows[0]));
    } catch { throw refuse('ACTIVITY_UNAVAILABLE'); }
  }
  // Many tenants in one round trip, each still read under its own RLS binding
  // (postgres-connection scanTenants). A missing row reads as null, as read does.
  async function readMany (tenants) {
    [...tenants].forEach(tenantOf);
    let rows;
    try {
      rows = await connection.scanTenants([...tenants], 'SELECT version::text,paused,suspended FROM ' + table +
        " WHERE tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid");
    } catch { throw refuse('ACTIVITY_UNAVAILABLE'); }
    return new Map([...rows].map(([tenant, found]) => [tenant, shape(tenant, found[0])]));
  }
  async function transition (actor, verb, { expectedVersion } = {}) {
    if (capability === 'reader') throw refuse('ACTIVITY_FORBIDDEN');
    if (!actor || ['principal', 'consumer'].some(key => typeof actor[key] !== 'string' || !ACTOR.test(actor[key]))) {
      throw new TypeError('Authenticated activity actor required');
    }
    const tenant = tenantOf(actor.tenant);
    if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) throw refuse('ACTIVITY_VERB_INVALID');
    try {
      let marked = false;
      const result = await connection.withTenant(tenant, async () => {
        await connection.query("SET LOCAL synchronous_commit = 'on'");
        const row = (await connection.query('SELECT version::text,paused,suspended FROM ' + table + ' WHERE tenant_id=$1 FOR UPDATE', [tenant])).rows[0];
        if (!row) throw refuse('ACTIVITY_NOT_PROVISIONED');
        if (expectedVersion !== undefined && Number(row.version) !== expectedVersion) throw refuse('ACTIVITY_VERSION_CONFLICT');
        // An operator verb that would lift a suspension first reads whether a
        // confirmed deletion set it (the row lock above orders this after the
        // confirmation's transaction). An owner never lifts one (policy).
        if (capability === 'operator' && row.suspended && verb === 'unsuspend') {
          row.deletionConfirmed = (await connection.query('SELECT 1 FROM ' + SCHEMA + '.tenant_lifecycle_ceremony WHERE tenant_id=$1 AND phase = ANY($2::text[]) LIMIT 1',
            [tenant, CONFIRMED])).rows.length > 0;
        }
        const next = policy.apply(capability, verb, row);
        if (next.paused === row.paused && next.suspended === row.suspended) return shape(tenant, row);
        const columns = capability === 'owner' ? 'paused=$3' : 'paused=$3,suspended=$4';
        const values = capability === 'owner' ? [tenant, row.version, next.paused] : [tenant, row.version, next.paused, next.suspended];
        const updated = (await connection.query('UPDATE ' + table + ' SET version=version+1,' + columns +
          ' WHERE tenant_id=$1 AND version=$2::bigint RETURNING version::text,paused,suspended', values)).rows[0];
        if (!updated) throw refuse('ACTIVITY_VERSION_CONFLICT');
        await connection.query('INSERT INTO ' + audit + ' (tenant_id,version,verb,authority,principal,consumer,paused,suspended) VALUES ($1,$2::bigint,$3,$4,$5,$6,$7,$8)',
          [tenant, updated.version, verb, capability, actor.principal, actor.consumer, updated.paused, updated.suspended]);
        if (pending) { await require('../writer-driven').mark((text, params) => connection.query(text, params), pending, tenant, { source: 'activity' }); marked = true; }
        return shape(tenant, updated);
      });
      if (marked && pending.hint) { try { pending.hint(tenant); } catch { /* the sweep recovers a lost hint */ } }
      return result;
    } catch (error) {
      if (KNOWN.has(error.code)) throw error;
      throw refuse('ACTIVITY_UNAVAILABLE');
    }
  }
  async function provision (actor) {
    if (capability !== 'operator') throw refuse('ACTIVITY_FORBIDDEN');
    if (!actor || ['principal', 'consumer'].some(key => typeof actor[key] !== 'string' || !ACTOR.test(actor[key]))) {
      throw new TypeError('Authenticated activity actor required');
    }
    const tenant = tenantOf(actor.tenant);
    return connection.withTenant(tenant, async () => {
      const inserted = (await connection.query('INSERT INTO ' + table + ' (tenant_id,version,paused,suspended) VALUES ($1,1,false,false) ON CONFLICT (tenant_id) DO NOTHING RETURNING version::text,paused,suspended', [tenant])).rows[0];
      if (inserted) await connection.query('INSERT INTO ' + audit + " (tenant_id,version,verb,authority,principal,consumer,paused,suspended) VALUES ($1,1,'provision','operator',$2,$3,false,false)",
        [tenant, actor.principal, actor.consumer]);
      return shape(tenant, inserted || (await connection.query('SELECT version::text,paused,suspended FROM ' + table + ' WHERE tenant_id=$1', [tenant])).rows[0]);
    });
  }
  return Object.freeze({ capability, read, readMany, ...(capability === 'reader' ? {} : { transition }),
    ...(capability === 'operator' ? { provision } : {}), close: () => suppliedConnection ? Promise.resolve() : connection.end() });
}

module.exports = { create };
