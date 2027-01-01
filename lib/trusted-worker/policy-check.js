'use strict';

// Privilege test for trusted workers (contract C6(3), round 6). A permissive
// policy whose USING or WITH CHECK is the constant true admits every tenant's
// rows to the roles it names, so it may name only trusted roles (the group
// roles nightscout_evaluator and nightscout_realtime; never PUBLIC, never a
// serving role). A trusted role reads clinical data only under the tenant
// binding and holds no write on a clinical table. It reads the catalogue,
// writes nothing, and reports relation and policy names only.
const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const WRITE = 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER';
const { SCHEMA } = require('../migrations/postgres-check');
const CLINICAL = Object.freeze(['entries_rows', 'treatments_rows', 'devicestatus', 'devicestatus_rows', 'devicestatus_days', 'profile', 'food', 'activity']);

function names (value, label) {
  if (!Array.isArray(value) || value.some(name => typeof name !== 'string' || !NAME.test(name)) || new Set(value).size !== value.length) {
    throw new TypeError('Explicit ' + label + ' required');
  }
  return value;
}

// Scans every policy of the database, and the clinical relations of the schema.
async function inspect (client, { trusted }) {
  names(trusted, 'trusted roles');
  if (!trusted.length) throw new TypeError('Explicit trusted roles required');
  const findings = [];
  const policies = (await client.query(`SELECT /* trusted-policy-check */ n.nspname AS schema,c.relname AS relation,p.polname AS policy,
      ARRAY(SELECT coalesce((SELECT rolname::text FROM pg_roles WHERE oid=r),'public') FROM unnest(p.polroles) r ORDER BY 1)::text[] AS roles
    FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE p.polpermissive AND (lower(pg_get_expr(p.polqual,p.polrelid))='true' OR lower(pg_get_expr(p.polwithcheck,p.polrelid))='true')
    ORDER BY 1,2,3`)).rows;
  for (const row of policies) {
    const outside = row.roles.filter(role => !trusted.includes(role));
    if (!row.roles.length || outside.length) findings.push({ kind: 'constant-true-policy', schema: row.schema, relation: row.relation, policy: row.policy, roles: outside });
  }
  // The clinical relations and the device-status day partitions.
  const writes = (await client.query(`SELECT /* trusted-clinical-writes */ r.rolname AS role,n.nspname AS schema,c.relname AS relation
    FROM pg_roles r CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE r.rolname=ANY($1::text[]) AND n.nspname=$2 AND c.relkind IN ('r','p','v','m','f')
      AND (c.relname=ANY($3::text[]) OR EXISTS (SELECT FROM pg_inherits i WHERE i.inhrelid=c.oid AND i.inhparent=to_regclass($4)))
      AND (has_table_privilege(r.oid,c.oid,$5) OR has_any_column_privilege(r.oid,c.oid,'INSERT,UPDATE,REFERENCES'))
    ORDER BY 1,2,3`, [trusted, SCHEMA, CLINICAL, SCHEMA + '.devicestatus_rows', WRITE])).rows;
  for (const row of writes) findings.push({ kind: 'trusted-clinical-write', role: row.role, schema: row.schema, relation: row.relation });
  return findings;
}

async function assertTrustedPolicies (client, options) {
  const findings = await inspect(client, options);
  if (findings.length) throw Object.assign(new Error('TRUSTED_POLICY_UNSAFE'), { code: 'TRUSTED_POLICY_UNSAFE', findings });
}

module.exports = { CLINICAL, inspect, assertTrustedPolicies };
