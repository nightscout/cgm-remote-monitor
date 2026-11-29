'use strict';

// The realtime window role (contracts C2(5), C6(3) as amended 2026-11-29; S4a
// round 4). Realtime builds each watched tenant's frame from its own read of
// the display window, through a read-only NOLOGIN role that the realtime login
// inherits (and cannot SET ROLE to). The role holds SELECT on what frame
// building reads (RT4 "Window role needs"): the lean entries and treatments
// rows and views with their decode helpers and the tenant's label and key maps, the device-status hot rows and
// their view (never the sealed days, C1(2), C1(5)), and the profile. Each
// table's own tenant policy binds the rows; the window is bounded by
// realtime's queries (C3(2)), not by a policy predicate. No write grant (C2(4)).
// Tenant settings and operator policy reach realtime through its trusted
// reader (trusted-worker/postgres.js), unchanged.

const KEY = 'realtime_window';
// Domains whose stream-era REVOKEs this role replaces (ordinary-deployment-grants realtimeGrants).
const DOMAINS = Object.freeze(['entries', 'treatments', 'devicestatus', 'profile']);
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

function quote (value) {
  if (typeof value !== 'string' || !NAME.test(value) || value.startsWith('pg_') || ['public', 'information_schema'].includes(value)) {
    throw new TypeError('Explicit realtime window identifier required');
  }
  return '"' + value + '"';
}

// namespaces: { entries, treatments, devicestatus, profile } (lean, sealed and
// document layouts), storageKeysNamespace, role (the NOLOGIN window role),
// member (the realtime login).
function grants ({ namespaces, storageKeysNamespace, role, member }) {
  if (!namespaces || DOMAINS.some(domain => !NAME.test(namespaces[domain] || ''))) throw new TypeError('Explicit realtime window namespaces required');
  const who = quote(role), schema = domain => quote(namespaces[domain]);
  // Lean entries and treatments: the reader grant of the lean binding (rows,
  // view, decode helpers, and the storage keys' reader grant).
  const sql = ['entries', 'treatments'].flatMap(domain => require('./lean-storage-binding').grants({
    namespace: namespaces[domain], storageKeysNamespace, domain, role, mode: 'reader' }));
  const relations = {
    devicestatus: [schema('devicestatus') + '."devicestatus_rows"', schema('devicestatus') + '."devicestatus"'],
    profile: [schema('profile') + '."profile"']
  };
  for (const domain of DOMAINS) {
    sql.push('GRANT USAGE ON SCHEMA ' + schema(domain) + ' TO ' + who,
      'GRANT SELECT ON ' + [...(relations[domain] || []), schema(domain) + '."schema_migrations"'].join(', ') + ' TO ' + who);
  }
  if (member !== undefined) sql.push('GRANT ' + who + ' TO ' + quote(member) + ' WITH INHERIT TRUE, SET FALSE');
  return Object.freeze(sql);
}

module.exports = { KEY, DOMAINS, grants };
