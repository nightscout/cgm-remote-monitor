'use strict';

const crypto = require('node:crypto');
const baseline = require('../support/postgres-baseline');
const connect = require('../../lib/storage/postgres-connection');
const decorate = require('../../lib/storage/postgres-write-clock');
const scope = require('../../lib/storage/tenant-scope');
const layout = require('../../lib/storage/lean-clinical-layout');
const { SCHEMA } = require('../../lib/migrations/postgres-check');

const LEAN = ['entries', 'treatments'];

// An api login on a suite database (tests/support/postgres-baseline.js): `replicas` connections with the write
// clock, two tenants with a clock row, and an admin client to seed and inspect.
module.exports = function clockPortLab ({ replicas = 2 } = {}) {
  const name = 'clock_' + crypto.randomBytes(8).toString('hex');
  const domains = ['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity', 'settings'];
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';
  const raw = [], clocks = [];
  let admin, mode, db;
  const lab = { name, domains, A, B, raw, clocks,
    table: 'entries',
    // The storage-port option that selects the lean layout of a domain (undefined otherwise).
    lean: domain => LEAN.includes(domain) ? { domain } : undefined,
    // The relation a domain's documents read from: lean entries and treatments have no SQL view, so their
    // documents are the layout's projection of the typed rows; every other domain is its table or view.
    relation: domain => LEAN.includes(domain) ? '(' + layout.logicalProjection({ domain }) + ') AS ' + domain : SCHEMA + '.' + domain,
    // Raw lean upsert (test seeding outside a storage port): the documents' typed
    // columns replace a stored row with the same identity. Runs in the caller's tenant transaction.
    async upsertLean (connection, domain, documents) {
      const options = lab.lean(domain);
      if (!options) throw new TypeError('Fixture lean domain required');
      return require('./lean-seed').upsertLean(connection, options, documents);
    },
    async open () {
      mode = scope.getTenancyMode();
      scope.setTenancyMode('multi');
      db = lab.db = await baseline.open();
      admin = lab.admin = db.admin;
      lab.version = (await admin.query('SELECT version() AS version')).rows[0].version;
      lab.appURI = await db.login('api');
      lab.role = db.roleOf(lab.appURI);
      for (let i = 0; i < replicas; i++) {
        const connection = await connect({ connectionString: lab.appURI, max: 4,
          application_name: name + '_' + i, statement_timeout: 10000, connectionTimeoutMillis: 5000 });
        raw.push(connection);
        clocks.push(decorate(connection));
      }
      await lab.reset();
    },
    async resetClinicalRows () {
      await admin.query('TRUNCATE ' + [...LEAN.map(domain => domain + '_rows'), 'devicestatus_rows', 'devicestatus_days', 'profile', 'food', 'activity', 'settings']
        .map(table => SCHEMA + '.' + table).join(', '));
    },
    async reset () {
      await lab.resetClinicalRows();
      await admin.query('DELETE FROM ' + SCHEMA + '.tenant_write_clock');
      lab.initial = Date.now() + 100000;
      await admin.query('INSERT INTO ' + SCHEMA + '.tenant_write_clock VALUES ($1,$3),($2,$3)', [A, B, lab.initial]);
    },
    async floor (tenant) {
      return Number((await admin.query('SELECT last_stamp FROM ' + SCHEMA + '.tenant_write_clock WHERE tenant_id=$1', [tenant])).rows[0].last_stamp);
    },
    async rows (tenant = A, after = -1) {
      return (await admin.query('SELECT doc FROM ' + lab.relation('entries') + ' WHERE tenant_id=$1 AND "srvModified">$2 ORDER BY "srvModified","_id"',
        [tenant, after])).rows.map(row => row.doc);
    },
    async waitForClockLock () {
      const deadline = Date.now() + 5000;
      do {
        const state = await admin.query(`SELECT pid,pg_blocking_pids(pid) AS blockers,query FROM pg_stat_activity
          WHERE application_name LIKE $1 AND wait_event_type='Lock' AND query LIKE '%tenant_write_clock%'`, [name + '_%']);
        if (state.rows.length > 0 && state.rows[0].blockers.length > 0) return state.rows[0];
        await new Promise(resolve => setTimeout(resolve, 10));
      } while (Date.now() < deadline);
      throw new Error('No actual PostgreSQL clock-row lock wait was observed');
    },
    async close () {
      const errors = [], attempt = async fn => {try {await fn();} catch(error) {errors.push(error);}};
      for (const connection of raw) await attempt(() => connection.end());
      if (db) await attempt(() => db.close());
      if (mode) scope.setTenancyMode(mode);
      if (errors.length) throw new globalThis.AggregateError(errors, 'Clock fixture owned cleanup refused');
    }
  };
  return lab;
};
