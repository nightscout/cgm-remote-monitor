'use strict';
// Native read-only admission and physical red/restored controls on owned objects.
// The coordinator supplies a disposable PostgreSQL URI; no Docker/global cleanup.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const { run } = require('../lib/migrations/postgres');
const admission = require('../lib/storage/postgres-clinical-readiness');
const grant = require('./fixtures/tenant-insertion-grants').grant;
const domains = ['entries', 'treatments', 'devicestatus', 'profile'];
const { optInSuite } = require('./support/opt-in');
const A = '11111111-1111-4111-8111-111111111111';
optInSuite(process.env.NS_TENANT_INSERTION_READINESS_TEST === '1' && !!process.env.NS_TEST_POSTGRES_ADMIN_URI,
  'NS_TENANT_INSERTION_READINESS_TEST=1 with disposable PostgreSQL')('clinical storage native admission', function () {
  this.timeout(60000);
  const prefix = 'ordread_' + crypto.randomBytes(7).toString('hex');
  const schemas = [], roles = [], clients = [], selected = {};
  // Entries and treatments are lean-only and device status is sealed (C3(3)): all three bind the storage keys.
  const keys = prefix + '_keys';
  let admin;
  const observations = [], capture = process.env.NS_TENANT_INSERTION_READINESS_CAPTURE;
  function observe (client, role) {
    if (!capture || role === 'operator') return client;
    const query = client.query.bind(client);
    client.query = async (text, values) => {
      const result = await query(text, values);
      if (typeof text === 'string' && /^SELECT/.test(text) && text.includes('has_')) {
        observations.push({ role, relation: values[0], rows: structuredClone(result.rows) });
      }
      return result;
    };
    return client;
  }
  const q = name => '"' + name + '"';
  async function bind (client, fn) {
    await client.query('BEGIN READ ONLY');
    try { await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [A]); return await fn(); }
    finally { await client.query('ROLLBACK'); }
  }
  const check = (domain, role = 'serving') => bind(selected[domain][role], async () => {
    await admission.metadata(selected[domain][role], { namespace: selected[domain].namespace, domain, mode: role,
      catalogue: selected[domain].catalogue, ...(['entries', 'treatments', 'devicestatus'].includes(domain) ? { storageKeysNamespace: keys } : {}) });
  });
  before(async () => {
    const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI; assert.match(new URL(uri).pathname, /test/i);
    if (capture) assert(path.isAbsolute(capture), 'explicit absolute observation capture required');
    admin = observe(new Client({ connectionString: uri, statement_timeout: 10000 }), 'operator'); await admin.connect();
    for (const mode of ['serving', 'reader', 'restore', 'inherited']) {
      const role = prefix + '_' + mode, password = crypto.randomBytes(24).toString('hex');
      await admin.query('CREATE ROLE ' + q(role) + " LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '" + password + "'");
      roles.push(role);
      const url = new URL(uri); url.username = role; url.password = password;
      const client = observe(new Client({ connectionString: url.toString(), statement_timeout: 10000 }), mode); await client.connect();
      clients.push(client); selected[mode] = { client, role };
    }
    await admin.query('CREATE SCHEMA ' + q(keys)); schemas.push(keys);
    await run('up', { direct: true, connectionString: uri, namespace: keys, catalogue: require('../lib/storage/lean-storage-keys').catalogue });
    for (const domain of domains) {
      const namespace = prefix + '_' + domain;
      const bound = ['entries', 'treatments', 'devicestatus'].includes(domain) ? { storageKeysNamespace: keys } : {};
      await admin.query('CREATE SCHEMA ' + q(namespace)); schemas.push(namespace);
      const catalogue = ['entries', 'treatments'].includes(domain) ? require('../lib/storage/lean-storage-keys').domainCatalogue(domain)
        : require('../lib/server/tenant-socket-order-port').catalogues[domain];
      assert(admission.selected(catalogue, domain));
      await run('up', { direct: true, connectionString: uri, namespace, catalogue, ...bound });
      for (const mode of ['reader','serving','restore']) {
        const role = selected[mode].role;
        await admin.query('GRANT USAGE ON SCHEMA ' + q(namespace) + ' TO ' + q(role));
        await grant(admin, { namespace, domain, role, mode, catalogue, ...bound });
      }
      selected[domain] = { namespace, catalogue, ...Object.fromEntries(['serving', 'reader', 'restore'].map(mode => [mode, selected[mode].client])) };
      // The lean tables take no document insert; profile and device status are seeded.
      if (!['profile', 'devicestatus'].includes(domain)) continue;
      await admin.query('BEGIN');
      try {
        await admin.query("SELECT set_config('app.current_tenant_id',$1,true)", [A]);
        // record-identity-parity, devicestatus-created-at-canonical: a device-status row has an ObjectId and a canonical created_at.
        const sealed = domain === 'devicestatus';
        await admin.query('INSERT INTO ' + q(namespace) + '.' + q(domain) + '(tenant_id,id_kind,doc) VALUES($1,$2,$3::jsonb)', [A, sealed ? 'objectid' : 'string',
          JSON.stringify(sealed ? { _id: '0000000000000000000000a1', created_at: '2026-11-07T00:00:00.000Z' } : { _id: 'synthetic-order', startDate: '2026-11-07T00:00:00Z' })]);
        await admin.query('COMMIT');
      } catch (error) { await admin.query('ROLLBACK'); throw error; }
    }
  });
  after(async () => {
    const errors = [];
    for (const client of clients) try { await client.end(); } catch (error) { errors.push(error); }
    if (admin) {
      for (const namespace of [...schemas].reverse()) try { await admin.query('DROP SCHEMA ' + q(namespace) + ' CASCADE'); } catch (error) { errors.push(error); }
      for (const role of [...roles].reverse()) try { await admin.query('DROP ROLE ' + q(role)); } catch (error) { errors.push(error); }
      await admin.end();
    }
    if (capture) fs.writeFileSync(capture, JSON.stringify({ observations, cleanupErrors: errors.map(error => error.code || 'UNKNOWN') }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    if (errors.length) throw new globalThis.AggregateError(errors, 'Owned clinical readiness cleanup refused');
  });
  it('admits all four clinical schemas for serving, reader and restore roles', async () => {
    for (const domain of domains) for (const mode of ['serving', 'reader', 'restore']) await check(domain, mode);
  });

  it('refuses an inherited writable witness and a reader with mutation privileges', async () => {
    const namespace = selected.profile.namespace, table = q(namespace) + '.profile';
    await admin.query('GRANT USAGE ON SCHEMA ' + q(namespace) + ' TO ' + q(selected.inherited.role));
    await admin.query('GRANT INSERT(resend_order) ON ' + table + ' TO ' + q(selected.inherited.role));
    await admin.query('GRANT ' + q(selected.inherited.role) + ' TO ' + q(selected.serving.role));
    try { await assert.rejects(check('profile'), /Unsafe clinical storage/); }
    finally { await admin.query('REVOKE ' + q(selected.inherited.role) + ' FROM ' + q(selected.serving.role)); }
    await check('profile');
    await admin.query('GRANT UPDATE(doc) ON ' + table + ' TO ' + q(selected.reader.role));
    try { await assert.rejects(check('profile', 'reader'), /Unsafe clinical storage/); }
    finally { await admin.query('REVOKE UPDATE(doc) ON ' + table + ' FROM ' + q(selected.reader.role)); }
    await check('profile', 'reader');
  });

  it('refuses sequence UPDATE on the selected resend order witness', async () => {
    const { namespace } = selected.profile, role = q(selected.serving.role);
    const found = await admin.query("SELECT pg_get_serial_sequence($1, 'resend_order') AS name", [namespace + '.profile']);
    const sequence = found.rows[0].name;
    assert.equal(sequence, namespace + '.profile_resend_order_seq');
    await admin.query('GRANT UPDATE ON SEQUENCE ' + sequence + ' TO ' + role);
    try { await assert.rejects(check('profile'), /Unsafe clinical storage/); }
    finally { await admin.query('REVOKE UPDATE ON SEQUENCE ' + sequence + ' FROM ' + role); }
    await check('profile');
  });

  it('refuses a seal lock without forced row security and readmits it after repair', async () => {
    const table = q(selected.devicestatus.namespace) + '.tenant_seal_lock';
    await admin.query('ALTER TABLE ' + table + ' NO FORCE ROW LEVEL SECURITY');
    try { await assert.rejects(check('devicestatus'), /Unsafe clinical storage sealed layout/); }
    finally { await admin.query('ALTER TABLE ' + table + ' FORCE ROW LEVEL SECURITY'); }
    await check('devicestatus');
  });
});
