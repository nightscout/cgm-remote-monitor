'use strict';

// A PostgreSQL database with the baseline (migrations/postgres) installed, for one suite, and logins that are
// members of the baseline's group roles. The schema name is fixed and the group roles are cluster-wide, so a
// suite isolates itself with its own database, never with its own schema or its own grants.
//
//   const lab = await baseline.open();          // NS_TEST_POSTGRES_ADMIN_URI: may create databases and roles
//   lab.url                                      // the admin's connection string to the suite's database
//   await lab.login('api')                       // connection string of a new login in nightscout_api
//   await lab.login(['seal_operator', 'seal_owner'])
//   await lab.close()                            // drops the database and the logins
//
// The first suite to need a baseline installs it once, through the shipping runner, into a template database
// named after the baseline's checksums; every suite database is a copy of it. A template is left in the
// cluster for the next run and is replaced by name when a migration file changes.
const crypto = require('node:crypto');
const { Client } = require('pg');
const { files } = require('../../lib/migrations/postgres-check');

const GROUP = /^[a-z][a-z_]{0,40}$/;
const random = bytes => crypto.randomBytes(bytes).toString('hex');

function target (source, database, user, password) {
  const url = new URL(source);
  url.pathname = '/' + database;
  if (user) { url.username = user; url.password = password; }
  // The shipping connection parser accepts sslmode only.
  if (!url.searchParams.has('sslmode')) url.searchParams.set('sslmode', 'disable');
  return url.toString();
}

async function withClient (connectionString, fn) {
  const client = new Client({ connectionString });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

function templateName () {
  const digest = crypto.createHash('sha256').update(files().map(file => file.name + ':' + file.checksum).join('\n')).digest('hex');
  return 'nightscout_test_template_' + digest.slice(0, 16);
}

// One installer at a time per cluster: concurrent suites wait on a session advisory lock, then find the template.
async function template (adminUrl) {
  const name = templateName();
  await withClient(adminUrl, async client => {
    await client.query("SELECT pg_advisory_lock(hashtext('nightscout-test-template'))");
    const found = await client.query('SELECT datistemplate FROM pg_database WHERE datname = $1', [name]);
    if (found.rows[0]?.datistemplate) return;
    // A copy left unmarked is an install that did not finish.
    if (found.rows.length) await client.query('DROP DATABASE "' + name + '" WITH (FORCE)');
    await client.query('CREATE DATABASE "' + name + '"');
    await require('../../lib/migrations/postgres').run('up', { direct: true, connectionString: target(adminUrl, name) });
    await client.query('ALTER DATABASE "' + name + '" IS_TEMPLATE true');
  });
  return name;
}

async function open (adminUrl = process.env.NS_TEST_POSTGRES_ADMIN_URI) {
  if (typeof adminUrl !== 'string' || !adminUrl) throw new TypeError('NS_TEST_POSTGRES_ADMIN_URI is required');
  const source = await template(adminUrl);
  const name = 'nightscout_test_' + random(8);
  await withClient(adminUrl, client => client.query('CREATE DATABASE "' + name + '" TEMPLATE "' + source + '"'));
  const url = target(adminUrl, name);
  const admin = new Client({ connectionString: url });
  await admin.connect();
  const logins = [];

  async function login (groups, { attributes = '' } = {}) {
    const list = [].concat(groups);
    if (!list.length || list.some(group => typeof group !== 'string' || !GROUP.test(group))) throw new TypeError('group role names required');
    if (!/^[A-Z ]*$/.test(attributes)) throw new TypeError('role attributes are upper-case keywords');
    const role = 'nstest_' + list[0] + '_' + random(6), password = random(12);
    await admin.query('CREATE ROLE "' + role + '" LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE ' + attributes + " PASSWORD '" + password + "'");
    logins.push(role);
    for (const group of list) await admin.query('GRANT "nightscout_' + group + '" TO "' + role + '"');
    return target(adminUrl, name, role, password);
  }

  async function close () {
    await admin.end().catch(() => {});
    await withClient(adminUrl, async client => {
      await client.query('DROP DATABASE IF EXISTS "' + name + '" WITH (FORCE)');
      for (const role of logins) await client.query('DROP ROLE IF EXISTS "' + role + '"');
    });
  }

  return { name, url, admin, login, close, roleOf: connectionString => decodeURIComponent(new URL(connectionString).username) };
}

module.exports = { open, templateName };
