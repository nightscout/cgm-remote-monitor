'use strict';

// SQL-standard function bodies bind references to the installation's tables
// and functions when its catalogue is installed. Each call uses the current
// transaction's tenant binding, including calls made from clinical views.
const catalogue = require('../../migrations/candidates/postgres-lean-storage-keys-v1.json');
const identifier = /^[a-z][a-z0-9_]{0,62}$/;

function quote (value) {
  if (typeof value !== 'string' || !identifier.test(value) || value.startsWith('pg_') ||
      ['public', 'information_schema'].includes(value)) throw new TypeError('Explicit storage-key identifier required');
  return '"' + value + '"';
}

function functions (namespace) {
  const schema = quote(namespace);
  return {
    tenantKey: schema + '.storage_tenant_key',
    ensureTenantKey: schema + '.ensure_storage_tenant_key',
    label: schema + '.storage_label',
    internLabel: schema + '.intern_storage_label'
  };
}

function domainCatalogue (domain) {
  if (domain === 'entries') return require('../../migrations/candidates/postgres-entries-lean-v1.json');
  if (domain === 'treatments') return require('../../migrations/candidates/postgres-treatments-lean-v1.json');
  throw new TypeError('Lean storage requires entries or treatments');
}

function grants ({ namespace, role, mode }) {
  if (!['reader', 'writer'].includes(mode)) throw new TypeError('Explicit storage-key role mode required');
  const schema = quote(namespace), who = quote(role), f = functions(namespace);
  const statements = [
    'GRANT SELECT ON ' + schema + '.schema_migrations TO ' + who,
    'GRANT USAGE ON SCHEMA ' + schema + ' TO ' + who,
    'GRANT SELECT ON ' + schema + '.storage_tenant_keys, ' + schema + '.storage_labels TO ' + who,
    'GRANT EXECUTE ON FUNCTION ' + f.tenantKey + '(), ' + f.label + '(text,integer) TO ' + who
  ];
  if (mode === 'writer') statements.push(
    'GRANT INSERT(tenant_id) ON ' + schema + '.storage_tenant_keys TO ' + who,
    'GRANT INSERT(tenant_id,kind,value) ON ' + schema + '.storage_labels TO ' + who,
    'GRANT EXECUTE ON FUNCTION ' + f.ensureTenantKey + '(), ' + f.internLabel + '(text,text) TO ' + who
  );
  return statements;
}

function erasureGrants ({ namespace, role }) {
  const schema = quote(namespace), who = quote(role);
  return ['GRANT USAGE ON SCHEMA ' + schema + ' TO ' + who,
    ...['storage_labels','storage_tenant_keys'].map(table =>
      'GRANT DELETE, SELECT(tenant_id) ON ' + schema + '.' + table + ' TO ' + who)];
}

async function admit (connection, namespace, mode, { maintenanceErasure = false } = {}) {
  if (typeof maintenanceErasure !== 'boolean' || (maintenanceErasure && mode !== 'writer') || !['reader','writer'].includes(mode)) throw new TypeError('Explicit storage-key role mode required');
  return checkAccess(connection, namespace, mode, maintenanceErasure);
}

function admitErasure (connection, namespace) {
  return checkAccess(connection, namespace, 'erasure', true);
}

// ensure_storage_tenant_key() is plpgsql since round 6 (0002, R6-LOCK): it looks
// the key up before inserting, so a tenant that has one takes no write lock on
// the key table. Its installed body must be the reviewed one, with the
// namespace token bound; the other three keep SQL-standard bodies.
function ensureBody (namespace) {
  const statement = catalogue.migrations.flatMap(migration => migration.up)
    .filter(sql => /^CREATE (OR REPLACE )?FUNCTION ensure_storage_tenant_key\(\)/.test(sql)).at(-1);
  return statement.split('$ensure$')[1].split('nightscout_migration_namespace').join(namespace);
}

async function checkAccess (connection, namespace, mode, maintenanceErasure) {
  const ns = quote(namespace), f = functions(namespace);
  const result = await connection.query(`SELECT c.relname, c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity
    AND NOT EXISTS(SELECT FROM pg_inherits WHERE c.oid IN(inhrelid,inhparent))
    AND NOT EXISTS(SELECT FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication))
    AND NOT pg_has_role(c.relowner,'MEMBER') AND NOT has_schema_privilege(c.relnamespace,'CREATE') AS secured,
    (SELECT jsonb_agg(jsonb_build_object('command',polcmd,'permissive',polpermissive,'roles',polroles,
      'using',pg_get_expr(polqual,polrelid),'check',pg_get_expr(polwithcheck,polrelid))) FROM pg_policy WHERE polrelid=c.oid) AS policies,
    has_table_privilege(c.oid,'SELECT') AS reads, has_column_privilege(c.oid,'tenant_id','SELECT') AS reads_tenant,
    has_table_privilege(c.oid,'DELETE')=$8 AS erasure,
    has_table_privilege(c.oid,'TRIGGER,REFERENCES,TRUNCATE') OR has_any_column_privilege(c.oid,'UPDATE,REFERENCES')
      OR has_sequence_privilege(pg_get_serial_sequence(t.name,t.idcol),'USAGE,SELECT,UPDATE') AS extra,
    (SELECT bool_and(has_column_privilege(c.oid,a.attnum,'INSERT')=($3 AND a.attname<>t.idcol))
      FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS inserts,
    (SELECT count(*)=4 AND bool_and(p.proowner=c.relowner AND NOT p.prosecdef AND (CASE WHEN p.oid=to_regprocedure($6)
        THEN p.prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql') AND p.prosrc=$9 AND p.proconfig IS NULL
        ELSE p.prosqlbody IS NOT NULL END))
      FROM pg_proc p WHERE p.oid IN(to_regprocedure($4),to_regprocedure($5),to_regprocedure($6),to_regprocedure($7))) AND
    has_function_privilege($4,'EXECUTE') AND has_function_privilege($5,'EXECUTE')
      AND has_function_privilege($6,'EXECUTE')=$3 AND has_function_privilege($7,'EXECUTE')=$3 AS executes
    FROM (VALUES ($1::text,'tenant_key'),($2::text,'label_key')) t(name,idcol)
    JOIN pg_class c ON c.oid=to_regclass(t.name)`, [ns + '.storage_tenant_keys', ns + '.storage_labels', mode === 'writer',
    f.tenantKey + '()', f.label + '(text,integer)', f.ensureTenantKey + '()', f.internLabel + '(text,text)', maintenanceErasure, ensureBody(namespace)]);
  const policy = require('./postgres-clinical-readiness').tenantPolicy;
  // Deletion uses only the tenant column and DELETE. A custodian can carry
  // the independently admitted restore grants on the same maintenance login.
  if (result.rows.length !== 2 || result.rows.some(r => !r.secured || !policy(r.policies) || !r.reads_tenant || !r.erasure || r.extra ||
      (mode !== 'erasure' && (!r.reads || !r.inserts || !r.executes)))) {
    throw new Error('Unsafe lean storage-key layout or privileges');
  }
}

module.exports = { catalogue, functions, grants, erasureGrants, domainCatalogue, quote, admit, admitErasure };
