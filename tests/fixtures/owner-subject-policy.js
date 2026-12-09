'use strict';
const crypto = require('node:crypto');
const { Client } = require('pg');
const request = require('supertest');
const baseline = require('../support/postgres-baseline');
const scope = require('../../lib/storage/tenant-scope');
const createStore = require('../../lib/subject-admin/postgres');
const { createSubjectAdmin } = require('../../lib/subject-admin/component');
const { createSubjectManagementApp } = require('../../lib/server/subject-management-app');
const createResolver = require('../../lib/tenant-resolution');
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const TARGET = '000000000000000000000001', NS = 'nightscout', CREDENTIAL_NS = 'nightscout';
const tables = Object.freeze({ subjects: NS + '.tenant_authorization_subjects', roles: NS + '.tenant_authorization_roles',
  links: NS + '.tenant_authorization_subject_roles', config: NS + '.tenant_authorization_config',
  audit: NS + '.tenant_subject_admin_audit', credentials: CREDENTIAL_NS + '.legacy_credential_subjects',
  policy: NS + '.tenant_owner_policy', actors: NS + '.tenant_owner_actors' });
const CATALOGUE = Object.freeze(['api:entries:read', 'api:entries:create']);
const digest = catalogue => crypto.createHash('sha256').update(JSON.stringify(catalogue.slice().sort())).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const actor = Object.freeze({ tenant: A, principal: 'manager', consumer: 'admin' });
async function createFixture () {
  const previousMode = scope.getTenancyMode(), stores = [], clients = [], state = {};
  let lab, admin;
  const f = { A, B, TARGET, NS, CREDENTIAL_NS, tables, actor, catalogue: CATALOGUE, digest, state };
  async function cleanup () {
    let firstError;
    for (const store of stores) { try { await store.close(); } catch (error) { if (!firstError) firstError = error; } }
    for (const client of clients) { try { await client.end(); } catch (error) { if (!firstError) firstError = error; } }
    admin = null;
    scope.setTenancyMode(previousMode);
    if (lab) { try { await lab.close(); } catch (error) { if (!firstError) firstError = error; } lab = null; }
    if (firstError) throw firstError;
  }

  try {
    scope.setTenancyMode('multi');
    lab = await baseline.open();
    admin = lab.admin; f.admin = admin;
    const adminURI = lab.url;
    f.versions = { postgres: (await admin.query('SHOW server_version')).rows[0].server_version, node: process.version };
    console.log('Owner policy fixture evidence ' + JSON.stringify({ ...f.versions }));
    // One login per identity, in the baseline's group roles (the privileges are the deployment's).
    const uris = { owner_writer: await lab.login('tenant_admin'), legacy_writer: await lab.login('tenant_admin'),
      owner_reader: await lab.login('tenant_admin'), root_writer: await lab.login('api') };
    f.login = lab.login; f.roleOf = lab.roleOf;
    f.adminURI = adminURI;
    f.writerURI = uris.owner_writer; f.legacyURI = uris.legacy_writer; f.readerURI = uris.owner_reader; f.rootURI = uris.root_writer;
    f.newStore = async (options = {}) => {
      const store = await createStore({ connectionString: uris.owner_writer,
        ownerPolicy: { catalogue: CATALOGUE.slice() }, ...options });
      stores.push(store); return store;
    };
    f.ownerStore = await f.newStore();
    f.rootStore = await f.newStore({ connectionString: uris.root_writer, plane: 'root' });
    const coarse = async current => { if (state.authorityError) throw new Error('synthetic authority unavailable'); return current.principal === 'manager'; };
    f.service = createSubjectAdmin({ store: f.ownerStore, authorizeManagement: coarse });
    const resolver = createResolver({ aliases: [{ host: 'one.example.test', tenant: A }, { host: 'two.example.test', tenant: B }] });
    const authenticateManagement = async ({ tenant, credential }) => {
      if (state.authError) throw new Error('synthetic identity unavailable');
      if (credential === 'synthetic-cross-tenant') return { ...actor, tenant: B };
      if (credential === 'synthetic-wrong-consumer') return { tenant, principal: 'manager', consumer: 'data' };
      return credential === 'synthetic-management-' + tenant ? { tenant, principal: 'manager', consumer: 'admin' } : null;
    };
    f.app = createSubjectManagementApp({ resolver, authenticateManagement, subjectAdmin: f.service });
    f.resolver = resolver;
    f.http = async (body, options = {}) => {
      const method = options.method || 'put', target = '/api/v2/authorization/subjects' + (method === 'delete' ? '/' + TARGET : '');
      let pending = request(options.app || f.app)[method](target).set('Host', options.host || 'one.example.test').timeout({ response: 20000 });
      const credential = options.credential === undefined ? 'synthetic-management-' + A : options.credential;
      if (credential !== null) pending = pending.set('Authorization', 'Bearer ' + credential);
      return body === undefined ? pending : pending.send(body);
    };
    f.proposal = (roles = ['reader']) => ({ _id: TARGET, name: 'Allowed Owner', roles });
    f.snapshot = async tenant => {
      const result = {};
      for (const table of [tables.subjects, tables.links, tables.credentials, tables.audit]) {
        result[table] = (await admin.query('SELECT * FROM ' + table + (tenant ? ' WHERE tenant_id=$1' : '') +
          ' ORDER BY tenant_id,' + (table === tables.audit ? 'event_id' : 'subject_id') + (table === tables.links ? ',role_name' : ''), tenant ? [tenant] : [])).rows;
      }
      return result;
    };
    f.reset = async () => {
      Object.assign(state, { authorityError: false, authError: false });
      for (const table of [tables.links, tables.credentials, tables.subjects, tables.audit, tables.actors, tables.policy, tables.roles, tables.config]) await admin.query('DELETE FROM ' + table);
      await admin.query(`INSERT INTO ${CREDENTIAL_NS}.legacy_credential_config (tenant_id,root_reference_id)
        VALUES ($1,'synthetic-root-a'),($2,'synthetic-root-b') ON CONFLICT DO NOTHING`, [A, B]);
      for (const [tenant, title] of [[A, 'Original'], [B, 'Foreign']]) {
        await admin.query(`INSERT INTO ${tables.config} (tenant_id,anonymous_roles) VALUES ($1,ARRAY['denied'])`, [tenant]);
        await admin.query(`INSERT INTO ${tables.subjects} (tenant_id,subject_id,display_name,notes,created_at) VALUES ($1,$2,$3,'preserved','2026-01-01T00:00:00.000Z')`, [tenant, TARGET, title]);
        await admin.query(`INSERT INTO ${tables.credentials} (tenant_id,subject_id,token_prefix) VALUES ($1,$2,$3)`, [tenant, TARGET, title.toLowerCase()]);
        for (const [role, permissions] of [['reader', ['api:entries:read']], ['uploader', ['api:entries:create']], ['outside', ['api:settings:admin']], ['wildcard', ['*']]]) {
          await admin.query(`INSERT INTO ${tables.roles} (tenant_id,name,permissions) VALUES ($1,$2,$3)`, [tenant, role, permissions]);
        }
        if (tenant === B) await admin.query(`INSERT INTO ${tables.roles} (tenant_id,name,permissions) VALUES ($1,'foreign-only',ARRAY['api:entries:read'])`, [B]);
        await admin.query(`INSERT INTO ${tables.links} (tenant_id,subject_id,role_name) VALUES ($1,$2,'reader')`, [tenant, TARGET]);
        await admin.query(`INSERT INTO ${tables.policy} (tenant_id,catalogue_digest,ceiling) VALUES ($1,$2,$3)`, [tenant, digest(CATALOGUE), CATALOGUE]);
        await admin.query(`INSERT INTO ${tables.actors} (tenant_id,principal,consumer,active,can_update,delegable) VALUES ($1,'manager','admin',true,true,$2)`, [tenant, CATALOGUE]);
      }
    };
    f.open = async (role = 'operator') => {
      const client = new Client({ connectionString: role === 'operator' ? adminURI : uris[role], application_name: 'owner-policy-independent-' + role });
      await client.connect(); clients.push(client); return client;
    };
    f.bound = async (client, tenant, fn) => {
      await client.query('BEGIN');
      try { await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]); const result = await fn(client); await client.query('COMMIT'); return result; }
      catch (error) { await client.query('ROLLBACK'); throw error; }
    };
    f.blockedBy = async pid => {
      const limit = Date.now() + 15000;
      for (;;) {
        const result = await admin.query('SELECT pid,query FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) AND pid<>pg_backend_pid()', [pid]);
        if (result.rows.length) return result.rows;
        if (Date.now() > limit) throw new Error('Expected real PostgreSQL lock waiter was not observed');
        await sleep(20);
      }
    };
    f.close = cleanup;
    await f.reset(); return f;
  } catch (error) { await cleanup(); throw error; }
}
module.exports = { createFixture, A, B, TARGET, CATALOGUE };
