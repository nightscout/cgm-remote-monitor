'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Client } = require('pg');
const { run } = require('../../lib/migrations/postgres');
const connect = require('../../lib/storage/postgres-connection');
const decorate = require('../../lib/storage/postgres-write-clock');
const scope = require('../../lib/storage/tenant-scope');
const keys = require('../../lib/storage/lean-storage-keys');
const leanWrite = require('../../lib/storage/lean-clinical-write');
const codec = require('../../lib/storage/lean-clinical-codec');

const LEAN = ['entries', 'treatments'];
const leanSelected = (catalogue, domain) => catalogue.migrations.some(m => m.operation?.kind === 'lean-clinical-v1' && m.operation.domain === domain);

module.exports = function clockPortLab ({ replicas = 2 } = {}) {
  const name = 'clock_' + crypto.randomBytes(8).toString('hex');
  const role = name + '_app';
  const domains = ['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity', 'settings'];
  const namespaces = { ...Object.fromEntries(domains.map(domain => [domain, name + '_' + domain])), clock: name + '_clock' };
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';
  const raw = [], clocks = [];
  let admin, mode, roleCreated = false;
  const ownedSchemas = new Set();
  const lab = { name, role, namespaces, domains, A, B, raw, clocks,
    // Entries and treatments use the lean layout: typed rows in <domain>_rows behind a read view.
    catalogues: Object.fromEntries(domains.map(domain => [domain, LEAN.includes(domain)
      ? keys.domainCatalogue(domain) : require('../../lib/server/serve/postgres-domains').get(domain).catalogue])),
    table: namespaces.entries + '.entries',
    storageKeys: name + '_keys',
    // The storage-port option that selects the lean layout of a domain (undefined otherwise).
    lean: domain => LEAN.includes(domain) && leanSelected(lab.catalogues[domain], domain)
      ? { domain, namespace: namespaces[domain], storageKeysNamespace: lab.storageKeys } : undefined,
    // Raw lean upsert (test seeding outside a storage port): the documents' typed
    // columns replace a stored row with the same identity, as the document fixture's
    // ON CONFLICT DO UPDATE SET doc did. Runs in the caller's tenant transaction.
    async upsertLean (connection, domain, documents) {
      const options = lab.lean(domain);
      if (!options) throw new TypeError('Fixture lean domain required');
      const write = leanWrite(connection, domain, options);
      const columns = codec.columns[domain].map(col => col === '_id' ? 'tagged_id' : col);
      const data = await write.payload(documents);
      await connection.query('INSERT INTO ' + write.rows + ' (tenant,' + columns.join(',') + ') SELECT ' +
        keys.functions(lab.storageKeys).tenantKey + '(),' + columns.map(col => 'p.' + col).join(',') +
        ' FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x(v,ord) CROSS JOIN LATERAL jsonb_populate_record(NULL::' +
        write.rows + ', x.v) AS p ORDER BY x.ord ON CONFLICT (tenant,tagged_id) DO UPDATE SET ' +
        columns.filter(col => col !== 'tagged_id').map(col => col + '=excluded.' + col).join(','), [data]);
    },
    async open () {
      mode = scope.getTenancyMode();
      scope.setTenancyMode('multi');
      const connectionString = process.env.NS_TEST_POSTGRES_ADMIN_URI;
      const url = new URL(connectionString);
      assert.match(url.pathname, /test/i, 'A disposable test database must be explicitly selected');
      admin = lab.admin = new Client({ connectionString });
      await admin.connect();
      lab.version = (await admin.query('SELECT version() AS version')).rows[0].version;
      const password = crypto.randomBytes(24).toString('hex');
      await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
      roleCreated = true;
      // The storage keys schema is installed first: lean entries/treatments rows and
      // sealed device-status days (devicestatus 0103) are keyed by it.
      const sealed = require('../../lib/storage/devicestatus-sealing').selected(lab.catalogues.devicestatus);
      const bound = kind => (sealed && kind === 'devicestatus') || lab.lean(kind) ? { storageKeysNamespace: lab.storageKeys } : {};
      await admin.query('CREATE SCHEMA "' + lab.storageKeys + '"');
      ownedSchemas.add(lab.storageKeys);
      await run('up', { direct: true, connectionString, namespace: lab.storageKeys, catalogue: keys.catalogue });
      for (const [kind, catalogue] of Object.entries({
        ...lab.catalogues,
        clock: require('../../migrations/candidates/postgres-write-clock-v1.json')
      })) {
        await admin.query('CREATE SCHEMA "' + namespaces[kind] + '"');
        ownedSchemas.add(namespaces[kind]);
        await run('up', { direct: true, connectionString, namespace: namespaces[kind], catalogue, ...bound(kind) });
        await admin.query(`GRANT USAGE ON SCHEMA "${namespaces[kind]}" TO "${role}"`);
      }
      for (const domain of domains) {
        await require('./tenant-insertion-grants').grant(admin, { namespace: namespaces[domain], domain, role,
          catalogue: lab.catalogues[domain], ...bound(domain) });
      }
      await admin.query(`GRANT SELECT,UPDATE(last_stamp,last_delete_stamp) ON "${namespaces.clock}".tenant_write_clock TO "${role}"`);
      url.username = role;
      url.password = password;
      lab.appURI = url.toString();
      for (let i = 0; i < replicas; i++) {
        const connection = await connect({ connectionString: lab.appURI, max: 4,
          application_name: name + '_' + i, statement_timeout: 10000, connectionTimeoutMillis: 5000 });
        raw.push(connection);
        clocks.push(decorate(connection, namespaces.clock));
      }
      await lab.reset();
    },
    async resetClinicalRows () {
      for (const domain of domains) {
        // Device status is an updatable view on the sealing catalogue; lean
        // entries/treatments keep their rows in <domain>_rows behind a read view.
        const clear = domain === 'devicestatus' ? 'DELETE FROM' : 'TRUNCATE';
        await admin.query(`${clear} "${namespaces[domain]}"."${domain}${lab.lean(domain) ? '_rows' : ''}"`);
        if (domain === 'devicestatus' && lab.storageKeys && await admin.query(`SELECT to_regclass($1) AS t`, [namespaces.devicestatus + '.devicestatus_days']).then(r => r.rows[0].t)) {
          await admin.query(`DELETE FROM "${namespaces.devicestatus}".devicestatus_days`);
        }
      }
    },
    async reset () {
      await lab.resetClinicalRows();
      await admin.query(`DELETE FROM "${namespaces.clock}".tenant_write_clock`);
      lab.initial = Date.now() + 100000;
      await admin.query(`INSERT INTO "${namespaces.clock}".tenant_write_clock VALUES ($1,$3),($2,$3)`, [A, B, lab.initial]);
    },
    async floor (tenant) {
      return Number((await admin.query(`SELECT last_stamp FROM "${namespaces.clock}".tenant_write_clock WHERE tenant_id=$1`, [tenant])).rows[0].last_stamp);
    },
    async rows (tenant = A, after = -1) {
      return (await admin.query(`SELECT doc FROM "${namespaces.entries}".entries WHERE tenant_id=$1 AND "srvModified">$2 ORDER BY "srvModified","_id"`,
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
      if (admin) {
        for (const namespace of [...ownedSchemas]) await attempt(async () => {
          await admin.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`); ownedSchemas.delete(namespace);
        });
        if (roleCreated) await attempt(async () => {await admin.query(`DROP ROLE IF EXISTS "${role}"`); roleCreated = false;});
        await attempt(() => admin.end());
      }
      if (mode) scope.setTenancyMode(mode);
      if (errors.length) throw new globalThis.AggregateError(errors, 'Clock fixture owned cleanup refused');
    }
  };
  return lab;
};
