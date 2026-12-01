'use strict';

// Privilege test for trusted workers (contract C6(3), round 6). A permissive
// policy whose USING or WITH CHECK is the constant true admits every tenant's
// rows to the roles it names, so it may name only trusted logins (never
// PUBLIC, never a serving role). A trusted login reads clinical data only
// under the tenant binding and holds no write on a clinical table. Run by the
// platform after grants (deploy bootstrap); it reads the catalogue, writes
// nothing, and reports relation and policy names only.
const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const WRITE = 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER';

function names (value, label) {
  if (!Array.isArray(value) || value.some(name => typeof name !== 'string' || !NAME.test(name)) || new Set(value).size !== value.length) {
    throw new TypeError('Explicit ' + label + ' required');
  }
  return value;
}

// `schemas` narrows the policy scan (a shared test database); a deployment
// scans its whole database.
async function inspect (client, { trusted, clinicalSchemas = [], schemas }) {
  names(trusted, 'trusted logins'); names(clinicalSchemas, 'clinical schemas');
  if (schemas !== undefined) names(schemas, 'schemas');
  if (!trusted.length) throw new TypeError('Explicit trusted logins required');
  const findings = [];
  const policies = (await client.query(`SELECT /* trusted-policy-check */ n.nspname AS schema,c.relname AS relation,p.polname AS policy,
      ARRAY(SELECT coalesce((SELECT rolname::text FROM pg_roles WHERE oid=r),'public') FROM unnest(p.polroles) r ORDER BY 1)::text[] AS roles
    FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE p.polpermissive AND (lower(pg_get_expr(p.polqual,p.polrelid))='true' OR lower(pg_get_expr(p.polwithcheck,p.polrelid))='true')
      AND ($1::text[] IS NULL OR n.nspname=ANY($1::text[]))
    ORDER BY 1,2,3`, [schemas ?? null])).rows;
  for (const row of policies) {
    const outside = row.roles.filter(role => !trusted.includes(role));
    if (!row.roles.length || outside.length) findings.push({ kind: 'constant-true-policy', schema: row.schema, relation: row.relation, policy: row.policy, roles: outside });
  }
  if (clinicalSchemas.length) {
    const writes = (await client.query(`SELECT /* trusted-clinical-writes */ r.rolname AS role,n.nspname AS schema,c.relname AS relation
      FROM pg_roles r CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE r.rolname=ANY($1::text[]) AND n.nspname=ANY($2::text[]) AND c.relkind IN ('r','p','v','m','f')
        AND (has_table_privilege(r.oid,c.oid,$3) OR has_any_column_privilege(r.oid,c.oid,'INSERT,UPDATE,REFERENCES'))
      ORDER BY 1,2,3`, [trusted, clinicalSchemas, WRITE])).rows;
    for (const row of writes) findings.push({ kind: 'trusted-clinical-write', role: row.role, schema: row.schema, relation: row.relation });
  }
  return findings;
}

async function assertTrustedPolicies (client, options) {
  const findings = await inspect(client, options);
  if (findings.length) throw Object.assign(new Error('TRUSTED_POLICY_UNSAFE'), { code: 'TRUSTED_POLICY_UNSAFE', findings });
}

module.exports = { inspect, assertTrustedPolicies };
