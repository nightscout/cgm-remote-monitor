'use strict';

// Tenant deletion (decision tenant-deletion-irreversible, contracts C6(5)),
// driven by the admin REST API (lib/tenant-registry/rest.js).
//
//   request  records the request and pauses the site (decision
//            deletion-request-auto-pauses). The time until confirmation is
//            the grace period.
//   cancel   until confirmation; restores the pause state from before.
//   confirm  the point of no return. One transaction marks the request
//            executing and suspends the site. The long-running step then
//            takes the tenant's maintenance window (suspend, drain writes
//            under the restore generation fence), erases every tenant row of
//            the lifecycle table list inside it, destroys the tenant's Vault
//            key and records completion. A step that stops is resumed by
//            confirming again.
//
// Nothing is exported here and nothing is kept: an export is the operator's
// separate step before the request. Every statement here runs as the operator
// role restore uses (`operatorSession`: the admin login may SET ROLE to it and
// inherits none of its privileges), so the window applies the same per-tenant
// restore-authority check, to that role.
const { createHash, randomUUID } = require('node:crypto');
const activity = require('../tenant-activity/deletion');
const maintenance = require('./maintenance-window');
const restoreResume = require('./restore-resume');
const { SCHEMA } = require('../migrations/postgres-check');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACTOR = /^[A-Za-z0-9_-]{1,128}$/;
const PENDING = ['requested', 'confirmed', 'executing'];
const REQUESTS = SCHEMA + '.tenant_lifecycle_requests';
const CEREMONY = SCHEMA + '.tenant_lifecycle_ceremony';
const fail = code => Object.assign(new Error(code), { code });
const refused = (id, code) => ({ id, outcome: 'refused', code });
// The window records what holds it as a digest; a deletion holds it under this one.
// Pool options for a session that runs as the operator role from its first statement.
const OPERATOR_ROLE = 'nightscout_operator';
const operatorSession = options => ({ ...options, options: [options.options, '-c role=' + OPERATOR_ROLE].filter(Boolean).join(' ') });
const windowDigest = requestId => createHash('sha256').update('tenant-deletion:' + requestId).digest('hex');

function create ({ pool, actor, lockKey, destroyKey, eraseTenant, pending, drainTimeoutMs = 30000, now = Date.now, inject } = {}) {
  if (typeof pool?.connect !== 'function' || typeof lockKey !== 'function' || typeof destroyKey !== 'function' || typeof eraseTenant !== 'function' ||
      !actor || !ACTOR.test(actor.principal || '') || !ACTOR.test(actor.consumer || '')) {
    throw new TypeError('Tenant deletion requires a pool, an actor, the tenant lock rule, the erase step and the key destroyer');
  }
  const operator = Object.freeze({ plane: 'operator', principal: actor.principal, consumer: actor.consumer });
  const step = async name => { if (inject) await inject(name); };
  // The long-running step of each tenant this process is executing, and the
  // code its last attempt stopped on (reported by the status resource).
  const running = new Map(), failures = new Map();
  let closed = false;

  function ids (tenant, requestId) {
    if (!UUID.test(tenant || '') || !UUID.test(requestId || '')) throw fail('TENANT_DELETION_INVALID');
  }
  // One transaction bound to the tenant (forced row security).
  async function bound (tenant, fn) {
    const client = await pool.connect(); let failure;
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant]);
      const result = await fn({ query: (text, values) => client.query(text, values) });
      const committed = await client.query('COMMIT');
      if (committed.command !== 'COMMIT') throw fail('TENANT_DELETION_FAILED');
      return result;
    } catch (error) {
      failure = error;
      try { await client.query('ROLLBACK'); } catch { /* the client is released as failed */ }
      throw error;
    } finally { client.release(failure); }
  }
  // The tenant's activity row serializes its deletion operations.
  async function serialize (connection, tenant) {
    return (await connection.query('SELECT 1 FROM ' + SCHEMA + '.tenant_activity WHERE tenant_id = $1 FOR UPDATE', [tenant])).rows.length === 1;
  }
  async function read (connection, tenant, requestId) {
    const row = (await connection.query('SELECT c.phase, r.phase AS request_phase, r.requested_at::text, c.confirmed_at::text, c.cancelled_at::text, c.executed_at::text FROM ' +
      CEREMONY + ' c JOIN ' + REQUESTS + ' r ON r.request_id = c.request_id AND r.tenant_id = c.tenant_id WHERE c.tenant_id = $1 AND c.request_id = $2', [tenant, requestId])).rows[0];
    if (!row) return null;
    const failure = row.phase === 'executing' && !running.has(tenant) ? failures.get(requestId) : undefined;
    return { id: tenant, request: requestId, phase: row.phase, erased: row.request_phase === 'executed', requestedAt: Number(row.requested_at),
      ...(row.confirmed_at === null ? {} : { confirmedAt: Number(row.confirmed_at) }), ...(row.cancelled_at === null ? {} : { cancelledAt: Number(row.cancelled_at) }),
      ...(row.executed_at === null ? {} : { executedAt: Number(row.executed_at) }), ...(failure ? { failure } : {}) };
  }

  async function request (tenant, requestId) {
    ids(tenant, requestId);
    try {
      return await bound(tenant, async connection => {
        const registered = (await connection.query('SELECT state FROM ' + SCHEMA + '.tenant_registry WHERE tenant_id = $1', [tenant])).rows[0];
        if (!registered) return refused(tenant, 'TENANT_NOT_FOUND');
        if (!await serialize(connection, tenant)) return refused(tenant, 'TENANT_PROVISION_INCOMPLETE');
        const same = await read(connection, tenant, requestId);
        if (same) return { ...same, outcome: 'existing' };
        const others = (await connection.query('SELECT phase FROM ' + CEREMONY + ' WHERE tenant_id = $1', [tenant])).rows.map(row => row.phase);
        if (others.includes('executed') || registered.state !== 'active') return refused(tenant, 'TENANT_DELETION_EXECUTED');
        if (others.some(phase => PENDING.includes(phase))) return refused(tenant, 'TENANT_DELETION_PENDING');
        await connection.query('INSERT INTO ' + REQUESTS + " (request_id, tenant_id, phase, requested_at) VALUES ($1, $2, 'requested', $3)", [requestId, tenant, now()]);
        await connection.query('INSERT INTO ' + CEREMONY + " (request_id, tenant_id, phase, requested_by, requested_consumer) VALUES ($1, $2, 'requested', $3, $4)",
          [requestId, tenant, operator.principal, operator.consumer]);
        await activity.requested(connection, { tenant, requestId, pending }, operator);
        return { ...await read(connection, tenant, requestId), outcome: 'created' };
      });
    } catch (error) {
      // The key names another tenant's request (the request id is unique across tenants).
      if (error?.code === '23505') return refused(tenant, 'TENANT_DELETION_KEY_REUSED');
      throw error;
    }
  }

  async function status (tenant, requestId) {
    ids(tenant, requestId);
    return await bound(tenant, connection => read(connection, tenant, requestId)) || refused(tenant, 'TENANT_DELETION_NOT_FOUND');
  }

  async function cancel (tenant, requestId) {
    ids(tenant, requestId);
    return bound(tenant, async connection => {
      await serialize(connection, tenant);
      const current = await read(connection, tenant, requestId);
      if (!current) return refused(tenant, 'TENANT_DELETION_NOT_FOUND');
      if (current.phase === 'cancelled') return { ...current, outcome: 'existing' };
      if (current.phase !== 'requested') return refused(tenant, 'TENANT_DELETION_CONFIRMED');
      const updated = await connection.query('UPDATE ' + CEREMONY + " SET phase = 'cancelled', cancelled_by = $3, cancelled_consumer = $4, cancelled_at = $5" +
        " WHERE request_id = $1 AND tenant_id = $2 AND phase = 'requested'", [requestId, tenant, operator.principal, operator.consumer, now()]);
      if (updated.rowCount !== 1) throw fail('TENANT_DELETION_FAILED');
      await activity.cancelled(connection, { tenant, requestId, pending }, operator);
      return { ...await read(connection, tenant, requestId), outcome: 'cancelled' };
    });
  }

  async function confirm (tenant, requestId) {
    ids(tenant, requestId);
    if (closed) throw fail('SERVICE_CLOSED');
    const result = await bound(tenant, async connection => {
      await serialize(connection, tenant);
      const current = await read(connection, tenant, requestId);
      if (!current) return refused(tenant, 'TENANT_DELETION_NOT_FOUND');
      if (current.phase === 'cancelled') return refused(tenant, 'TENANT_DELETION_CANCELLED');
      if (current.phase === 'executed') return { ...current, outcome: 'executed' };
      if (current.phase === 'requested') {
        const at = now();
        const updated = await connection.query('UPDATE ' + CEREMONY + " SET phase = 'executing', confirmed_by = $3, confirmed_consumer = $4, confirmed_at = $5," +
          " claim_id = $6, started_by = $3, started_consumer = $4, started_at = $5 WHERE request_id = $1 AND tenant_id = $2 AND phase = 'requested'",
        [requestId, tenant, operator.principal, operator.consumer, at, randomUUID()]);
        if (updated.rowCount !== 1) throw fail('TENANT_DELETION_FAILED');
        await activity.executing(connection, { tenant, requestId, pending }, operator);
      }
      return { ...await read(connection, tenant, requestId), outcome: 'accepted' };
    });
    if (result.outcome === 'accepted') start(tenant, requestId);
    return result;
  }

  function start (tenant, requestId) {
    if (running.has(tenant)) return;
    failures.delete(requestId);
    const work = execute(tenant, requestId).catch(error => {
      failures.set(requestId, typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : 'TENANT_DELETION_FAILED');
    }).finally(() => running.delete(tenant));
    running.set(tenant, work);
  }

  async function execute (tenant, requestId) {
    const digest = windowDigest(requestId), locks = [{ tenant, key: lockKey(tenant) }];
    // An earlier attempt that stopped inside its window left the tenant
    // suspended under this deletion's digest: reopen it, then look again.
    const resumer = restoreResume.create({ locks, pool });
    try {
      const seen = await resumer.inspect(tenant);
      if (seen.phase === 'suspended' && seen.artifactDigest === digest) await resumer.resume(tenant, { claimId: seen.claimId });
    } finally { await resumer.close(); }
    const erased = await bound(tenant, async connection => (await connection.query('SELECT phase FROM ' + REQUESTS +
      ' WHERE request_id = $1 AND tenant_id = $2', [requestId, tenant])).rows[0]?.phase === 'executed');
    if (!erased) {
      const controller = maintenance.create({ locks, pool, drainTimeoutMs });
      try {
        // Suspend, drain, then one transaction: no write of the tenant commits after it.
        await controller.withRestore(tenant, { artifactDigest: digest }, async ({ connection }) => {
          await eraseTenant(connection, { tenant });
          await step('deletion-erase');
          const recorded = await connection.query('UPDATE ' + REQUESTS + " SET phase = 'executed', executed_at = $3 WHERE request_id = $1 AND tenant_id = $2 AND phase = 'requested'",
            [requestId, tenant, now()]);
          if (recorded.rowCount !== 1) throw fail('TENANT_DELETION_FAILED');
        });
      } finally { await controller.close(); }
    }
    await step('deletion-keys');
    await destroyKey(tenant);
    await bound(tenant, async connection => {
      const completed = await connection.query('UPDATE ' + CEREMONY + " SET phase = 'executed', executed_by = $3, executed_consumer = $4, executed_at = greatest($5::bigint, started_at)" +
        " WHERE request_id = $1 AND tenant_id = $2 AND phase = 'executing'", [requestId, tenant, operator.principal, operator.consumer, now()]);
      if (completed.rowCount !== 1) throw fail('TENANT_DELETION_FAILED');
    });
  }

  return Object.freeze({ request, status, cancel, confirm,
    // The long-running step of a tenant, for a caller that waits (tests, shutdown).
    settled: tenant => running.get(tenant) || Promise.resolve(),
    async close () { closed = true; await Promise.allSettled([...running.values()]); } });
}

module.exports = { create, windowDigest, operatorSession, OPERATOR_ROLE };
