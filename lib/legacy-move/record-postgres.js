'use strict';

// PostgreSQL adapter of the migration record (record.js), in the admin role's
// migration namespace (catalogue: postgres-candidate.json, installed by the
// operator with `nightscout migrate up`). The controller's identity is the only
// writer; grants() names exactly what it needs.
const { Pool } = require('pg');
const { FIELDS } = require('./record');

const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const ROLE = /^[a-z][a-z0-9_]{0,62}$/;
const fail = code => Object.assign(new Error(code), { code });
const COLUMNS = Object.freeze({ tenant: 'tenant_id', hostname: 'hostname', legacyUpstream: 'legacy_upstream', cohort: 'cohort',
  source: 'source', state: 'state', resumeState: 'resume_state', active: 'active', follow: 'follow', followSince: 'follow_since',
  stopped: 'stopped', stoppedAt: 'stopped_at', drainUntil: 'drain_until', notifications: 'notifications', cleanSince: 'clean_since',
  comparedAt: 'compared_at', compareOk: 'compare_ok', compareReceipt: 'compare_receipt', loadReceipt: 'load_receipt',
  flippedAt: 'flipped_at', retiredAt: 'retired_at', enrolledAt: 'enrolled_at', updatedAt: 'updated_at', revision: 'revision' });
const TIMES = new Set(['followSince', 'stoppedAt', 'drainUntil', 'cleanSince', 'comparedAt', 'flippedAt', 'retiredAt', 'enrolledAt', 'updatedAt']);
if (FIELDS.some(field => !COLUMNS[field])) throw new Error('migration record columns out of step');

function namespaceOf (value) {
  if (typeof value !== 'string' || !NAME.test(value) || value === 'public' || value.startsWith('pg_') || value === 'information_schema') throw fail('MIGRATION_CONFIG_INVALID');
  return '"' + value + '"';
}
const toRow = (field, value) => value === null || value === undefined ? null : TIMES.has(field) ? new Date(value) : value;
function fromRow (row) {
  if (!row) return null;
  return Object.fromEntries(FIELDS.map(field => {
    const value = row[COLUMNS[field]];
    return [field, value === null ? null : TIMES.has(field) ? value.getTime() : field === 'revision' ? Number(value) : value];
  }));
}

// The writer's privileges, for the operator's grant step.
function grants ({ namespace, writer }) {
  const ns = namespaceOf(namespace);
  if (!ROLE.test(writer || '')) throw fail('MIGRATION_CONFIG_INVALID');
  return Object.freeze(['GRANT USAGE ON SCHEMA ' + ns + ' TO "' + writer + '"',
    'GRANT SELECT ON ' + ns + '.schema_migrations TO "' + writer + '"',
    'GRANT SELECT, INSERT, UPDATE ON ' + ns + '.legacy_moves TO "' + writer + '"',
    'GRANT SELECT, UPDATE (generation) ON ' + ns + '.legacy_move_route_clock TO "' + writer + '"']);
}

async function create ({ connectionString, namespace, applicationName = 'nightscout-admin-migration' }) {
  const ns = namespaceOf(namespace), moves = ns + '.legacy_moves', clock = ns + '.legacy_move_route_clock';
  await require('../migrations/postgres').run('check', { direct: true, connectionString, namespace, catalogue: require('./postgres-candidate.json') });
  const pool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 5000, statement_timeout: 10000, application_name: applicationName });
  async function transaction (body, mode = 'BEGIN') {
    const client = await pool.connect();
    try {
      await client.query(mode);
      const value = await body(client);
      await client.query('COMMIT');
      return value;
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; } finally { client.release(); }
  }
  const select = 'SELECT ' + FIELDS.map(field => COLUMNS[field]).join(',') + ' FROM ' + moves;
  return Object.freeze({
    async get (tenant) { return fromRow((await pool.query(select + ' WHERE tenant_id=$1', [tenant])).rows[0]); },
    async list ({ tenants, cohort } = {}) {
      const where = [], values = [];
      if (tenants) { values.push(tenants); where.push('tenant_id = ANY($' + values.length + '::uuid[])'); }
      if (cohort !== undefined) { values.push(cohort); where.push('cohort = $' + values.length); }
      return (await pool.query(select + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY tenant_id::text', values)).rows.map(fromRow);
    },
    insert: record => transaction(async client => {
      const fields = FIELDS.filter(field => field !== 'revision');
      try {
        const row = (await client.query('INSERT INTO ' + moves + ' (' + fields.map(field => COLUMNS[field]).join(',') + ',revision) VALUES (' +
          fields.map((_, i) => '$' + (i + 1)).join(',') + ',1) RETURNING ' + FIELDS.map(field => COLUMNS[field]).join(','),
        fields.map(field => toRow(field, record[field])))).rows[0];
        await client.query('UPDATE ' + clock + ' SET generation = generation + 1 WHERE singleton');
        return fromRow(row);
      } catch (error) {
        if (error.code === '23505') throw fail(/hostname/.test(error.constraint || '') ? 'MIGRATION_HOSTNAME_TAKEN' : 'MIGRATION_ENROLL_CONFLICT');
        throw error;
      }
    }),
    update: (tenant, revision, changes, { route = false } = {}) => transaction(async client => {
      const fields = Object.keys(changes);
      if (fields.some(field => !COLUMNS[field] || ['tenant', 'revision', 'enrolledAt'].includes(field))) throw fail('MIGRATION_CONFIG_INVALID');
      // The clock row is taken first, so route changes commit in generation order.
      if (route) await client.query('UPDATE ' + clock + ' SET generation = generation + 1 WHERE singleton');
      const row = (await client.query('UPDATE ' + moves + ' SET ' + fields.map((field, i) => COLUMNS[field] + '=$' + (i + 3)).join(',') +
        (fields.length ? ',' : '') + 'revision=revision+1 WHERE tenant_id=$1 AND revision=$2 RETURNING ' + FIELDS.map(field => COLUMNS[field]).join(','),
      [tenant, revision, ...fields.map(field => toRow(field, changes[field]))])).rows[0];
      if (!row) throw fail('MIGRATION_CONCURRENT_CHANGE');
      return fromRow(row);
    }),
    // One snapshot: the generation and the routes it numbers.
    routes: () => transaction(async client => {
      const generation = Number((await client.query('SELECT generation FROM ' + clock + ' WHERE singleton')).rows[0].generation);
      const routes = (await client.query('SELECT hostname, active, legacy_upstream, tenant_id::text AS tenant FROM ' + moves + ' ORDER BY hostname')).rows;
      return { generation, routes };
    }, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'),
    close: () => pool.end()
  });
}

module.exports = { create, grants };
