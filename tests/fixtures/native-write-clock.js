'use strict';

// The tenant write clock a native fixture's api connection needs
// (decision multitenant-requires-write-clock): every multitenant history write
// stamps srvModified from its tenant's clock row inside the write's own
// transaction (lib/storage/postgres-write-clock). Provisioning creates the row
// (lib/tenant-registry/provision.js) and the api group role may read and advance it
// (0008_grants.sql); a fixture that composes the api
// storage by hand does the same here.
const decorate = require('../../lib/storage/postgres-write-clock');
const dates = require('../../lib/server/srv-dates');
const { SCHEMA } = require('../../lib/migrations/postgres-check');

// admin: a connected pg Client on a suite database (tests/support/postgres-baseline.js); the api group role
// already holds the clock grants of the baseline. Seeds the tenants' clock rows.
async function provision (admin, { tenants }) {
  for (const tenant of tenants) {
    await admin.query('INSERT INTO ' + SCHEMA + '.tenant_write_clock (tenant_id, last_stamp) VALUES ($1, $2) ON CONFLICT (tenant_id) DO NOTHING',
      [tenant, Date.now()]);
  }
}

// The api's data connection: the plain connection decorated with the clock.
// `query` is the plain connection's own property, read at call time: a
// fixture's fault injection on either object reaches both, and data access
// still sees one connection (it joins reads by comparing `query`).
function clocked (connection) {
  const decorated = decorate(connection);
  Object.defineProperty(decorated, 'query', { enumerable: true,
    get: () => connection.query, set: value => { connection.query = value; } });
  return decorated;
}

// A MongoDB differential oracle has no database clock, but under the process's
// multitenant mode its writes still stamp from one. It runs inside a stand-in
// allocator with the same contract: one tenant, strictly increasing stamps.
let floor = 0;
function referenceClock (tenant, fn) {
  return dates.withAllocator({ tenant, active: true, next: now => (floor = Math.max(now, floor + 1)) }, fn);
}

module.exports = { provision, clocked, referenceClock };
