'use strict';

const publicPolicyRoles = require('../storage/postgres-public-policy-roles');
const columns = {
  tenant_notification_heads: [
    ['tenant_id', 'uuid', true], ['consumer', 'text', true], ['dedup_key', 'text', true],
    ['request_id', 'uuid', false, true], ['blocked_until', 'bigint', true, true]
  ],
  tenant_notification_requests: [
    ['tenant_id', 'uuid', true], ['request_id', 'uuid', true], ['consumer', 'text', true], ['dedup_key', 'text', true],
    ['origin', 'text', true], ['config_identity', 'text', true], ['payload', 'jsonb', true], ['state', 'text', true, true],
    ['created_at', 'bigint', true], ['next_at', 'bigint', true, true], ['attempt', 'integer', true, true],
    ['attempt_token', 'uuid', false, true], ['attempt_until', 'bigint', false, true], ['accepted_at', 'bigint', false, true],
    ['receipt', 'jsonb', false, true], ['cleared_at', 'bigint', false, true]
  ],
  tenant_notification_state: [['tenant_id', 'uuid', true], ['consumer', 'text', true], ['revision', 'bigint', true, true],
    ['config_identity', 'text', true, true], ['producer', 'jsonb', true, true]],
  schema_migrations: [['name', 'text', true], ['checksum', 'text', true], ['applied_at', 'timestamp with time zone', true]]
};
const keys = { tenant_notification_heads: ['tenant_id', 'consumer', 'dedup_key'],
  tenant_notification_requests: ['tenant_id', 'request_id'], tenant_notification_state: ['tenant_id', 'consumer'], schema_migrations: ['name'] };
const canonical = value => typeof value === 'string' ? value.toLowerCase().replace(/::text/g, '').replace(/[\s()]/g, '') : '';
const tenantPolicy = canonical("tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid");
const fail = () => { throw new Error('NOTIFICATION_SCHEMA_UNSAFE'); };
// Discovery (C6(3)-(4), round 6): requests and producer state carry, beside
// the tenant policy, one SELECT policy USING (true) for the outbox login
// alone. The outbox login must hold it; the alarm login must not.
function shape (row, table, stateReadOnly) {
  const ledger = table === 'schema_migrations', readonly = ledger || stateReadOnly;
  if (!row || row.kind !== 'r' || row.persistence !== 'p' || row.owns || row.schema_writes || !row.reads ||
      row.broad_writes || (readonly ? row.any_writes : !row.inserts) || !Array.isArray(row.columns) ||
      row.columns.length !== columns[table].length || JSON.stringify(row.primary_key) !== JSON.stringify(keys[table])) fail();
  columns[table].forEach(([name, type, notNull, updates], index) => {
    const found = row.columns[index];
    if (!found || found.name !== name || found.type !== type || found.not_null !== notNull ||
        found.updates !== (!readonly && !!updates) || (!readonly && found.inserts !== true)) fail();
  });
  if (!ledger) {
    const discovered = table !== 'tenant_notification_heads';
    if (!row.secured || !Array.isArray(row.policies) || row.policies.length !== (discovered ? 2 : 1)) fail();
    const policy = row.policies.find(item => item.command === '*');
    if (!policy) fail();
    if (discovered) {
      const read = row.policies.find(item => item.command === 'r');
      if (!read || read.permissive !== true || read.using !== 'true' || read.check !== null || !Array.isArray(read.roles) ||
          read.roles.length !== 1 || String(read.roles[0]) === '0' || String(read.roles[0]) === row.owner ||
          (String(read.roles[0]) === row.login_role) === stateReadOnly) fail();
    }
    if (policy.command !== '*' || policy.permissive !== true || !publicPolicyRoles(policy.roles) ||
        canonical(policy.using) !== tenantPolicy || canonical(policy.check) !== tenantPolicy) fail();
  }
}
const candidates = require('./postgres-candidate.json').migrations;
module.exports = async function assertNotificationReadiness (db, namespace, {stateReadOnly = false, alarmTable, onMetadata, diagnosticMaxRows, diagnosticMaxBytes} = {}) {
  if (typeof stateReadOnly !== 'boolean' || stateReadOnly && (typeof alarmTable !== 'string' || !/^"[a-z][a-z0-9_]{0,62}"\.tenant_alarm_suppression$/.test(alarmTable))) fail();
  const observe = require('../storage/metadata-observer')({onMetadata,maxRows:diagnosticMaxRows,maxBytes:diagnosticMaxBytes});
  const role = (await db.query(`SELECT /* notification-readiness-role */ r.rolsuper,r.rolbypassrls,r.rolcreaterole,r.rolcreatedb,r.rolreplication,
    pg_has_role(current_user,n.nspowner,'MEMBER') AS owns_schema,
    has_schema_privilege(n.oid,'USAGE') AS uses_schema,
    has_schema_privilege(n.oid,'CREATE') AS schema_writes,
    has_database_privilege(current_database(),'CREATE') AS database_create,
    EXISTS (SELECT 1 FROM pg_roles elevated WHERE (elevated.rolsuper OR elevated.rolbypassrls OR elevated.rolcreaterole OR elevated.rolcreatedb OR elevated.rolreplication)
      AND pg_has_role(current_user,elevated.oid,'MEMBER')) AS elevated_membership,
    EXISTS (SELECT 1 FROM pg_namespace other WHERE other.nspname !~ '^pg_' AND other.nspname <> 'information_schema'
      AND has_schema_privilege(other.oid,'CREATE')) AS any_schema_writes,
    EXISTS (SELECT 1 FROM pg_class other JOIN pg_namespace space ON space.oid=other.relnamespace
      WHERE space.nspname !~ '^pg_' AND space.nspname <> 'information_schema' AND other.relkind IN ('r','p','v','m','f')
      AND ${stateReadOnly ? 'other.oid<>to_regclass($2)' : "NOT (space.nspname=$1 AND other.relname IN ('tenant_notification_heads','tenant_notification_requests','tenant_notification_state'))"}
      AND (has_table_privilege(other.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        OR has_any_column_privilege(other.oid,'INSERT,UPDATE,REFERENCES'))) AS foreign_writes
    FROM pg_roles r CROSS JOIN pg_namespace n WHERE r.rolname=current_user AND n.nspname=$1`, stateReadOnly ? [namespace, alarmTable] : [namespace])).rows;
  await observe('role', role);
  if (role.length !== 1 || !role[0].uses_schema || role[0].rolsuper || role[0].rolbypassrls || role[0].rolcreaterole ||
      role[0].rolcreatedb || role[0].rolreplication || role[0].owns_schema || role[0].schema_writes ||
      role[0].any_schema_writes || role[0].database_create || role[0].elevated_membership || role[0].foreign_writes) fail();
  for (const table of stateReadOnly ? ['tenant_notification_state', 'schema_migrations'] : Object.keys(columns)) {
    const rows = (await db.query(`SELECT /* notification-readiness-table */ c.relkind AS kind,c.relpersistence AS persistence,c.relowner::text AS owner,
      (SELECT oid::text FROM pg_roles WHERE rolname=current_user) AS login_role,
      c.relrowsecurity AND c.relforcerowsecurity AS secured,pg_has_role(current_user,c.relowner,'MEMBER') AS owns,
      has_schema_privilege(c.relnamespace,'CREATE') AS schema_writes,
      has_table_privilege(c.oid,'SELECT') AS reads,has_table_privilege(c.oid,'INSERT') AS inserts,
      has_table_privilege(c.oid,'UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES') OR has_any_column_privilege(c.oid,'REFERENCES') AS broad_writes,
      has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES') OR has_any_column_privilege(c.oid,'INSERT,UPDATE,REFERENCES') AS any_writes,
      (SELECT jsonb_agg(jsonb_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),'not_null',a.attnotnull,
        'updates',has_column_privilege(c.oid,a.attname,'UPDATE'),'inserts',has_column_privilege(c.oid,a.attname,'INSERT')) ORDER BY a.attnum)
        FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS columns,
      (SELECT jsonb_agg(a.attname ORDER BY k.ordinality) FROM pg_index i,
        unnest(i.indkey) WITH ORDINALITY k(number,ordinality) JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.number
        WHERE i.indrelid=c.oid AND i.indisprimary) AS primary_key,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('command',p.polcmd,'roles',p.polroles,'permissive',p.polpermissive,
        'using',pg_get_expr(p.polqual,p.polrelid),'check',pg_get_expr(p.polwithcheck,p.polrelid)))
        FROM pg_policy p WHERE p.polrelid=c.oid),'[]'::jsonb) AS policies
      FROM pg_class c WHERE c.oid=to_regclass($1)`, ['"' + namespace + '".' + table])).rows;
    await observe('table', rows, table);
    if (rows.length !== 1) fail();
    shape(rows[0], table, stateReadOnly);
  }
  // The ACK marker: an owner-rights function of the table owner, private,
  // executable by the alarm login only (stateReadOnly), with its reviewed body.
  const prefix = '"' + namespace + '".';
  const mark = (await db.query(`SELECT /* notification-readiness-mark */ p.prosecdef,p.prosrc,p.proconfig,
    p.proowner=(SELECT relowner FROM pg_class WHERE oid=to_regclass($2)) AS owner_matches,
    has_function_privilege(p.oid,'EXECUTE') AS executable,
    NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0) AS private
    FROM pg_proc p WHERE p.oid=to_regprocedure($1)`, [prefix + 'tenant_notification_mark_ack(uuid,text)', prefix + 'tenant_notification_state'])).rows;
  const body = candidates.flatMap(migration => migration.up).find(sql => sql.startsWith('CREATE FUNCTION tenant_notification_mark_ack')).split('$mark$')[1];
  if (mark.length !== 1 || !mark[0].prosecdef || mark[0].prosrc !== body || !mark[0].owner_matches || !mark[0].private ||
      mark[0].executable !== stateReadOnly || mark[0].proconfig?.length !== 1 ||
      !['search_path=' + namespace + ', pg_catalog', 'search_path="' + namespace + '", pg_catalog'].includes(mark[0].proconfig[0])) fail();
  const history = (await db.query('SELECT /* notification-readiness-ledger */ name,checksum FROM "' + namespace + '".schema_migrations ORDER BY name')).rows;
  await observe('ledger', history, 'schema_migrations');
  if (history.length !== candidates.length || history.some((row, index) => row.name !== candidates[index].name || row.checksum !== candidates[index].checksum)) fail();
};
