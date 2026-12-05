'use strict';

const { isDeepStrictEqual } = require('node:util');
const sealing = require('./devicestatus-sealing');
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

function fail (detail) {
  return new Error('Unsafe clinical storage ' + detail);
}
const expression = value => typeof value === 'string' ? value.replace(/::text|\s|[()]/g, '') : '';
const BINDING = expression("tenant_id=NULLIF(current_setting('app.current_tenant_id',true),'')::uuid");
function policy (rows) {
  return Array.isArray(rows) && rows.length === 1 && rows[0].command === '*' && rows[0].permissive === true &&
    isDeepStrictEqual(rows[0].roles, ['0']) && expression(rows[0].using) === BINDING && expression(rows[0].check) === BINDING;
}
// Device-status tenant days (devicestatus-sealing.js): the logical view and
// its write trigger, the partitioned hot rows, the sealed days bound to the
// integer tenant key, and the per-tenant seal lock.
async function sealingSchema (connection, namespace) {
  const keys = (await connection.query(`SELECT n.nspname FROM pg_constraint c JOIN pg_class t ON t.oid=c.confrelid
    JOIN pg_namespace n ON n.oid=t.relnamespace WHERE c.conrelid=to_regclass($1) AND c.contype='f' AND t.relname='storage_tenant_keys'`,
  [namespace + '.devicestatus_days'])).rows;
  if (keys.length !== 1) throw fail('sealed layout');
  const checked = (await connection.query(`SELECT
    v.relkind='v' AND 'security_invoker=true'=ANY(v.reloptions) AS invoker,
    v.relowner=r.relowner AND r.relowner=d.relowner AND r.relkind='p' AND r.relrowsecurity AND r.relforcerowsecurity
      AND d.relkind='r' AND d.relrowsecurity AND d.relforcerowsecurity AND NOT d.relispartition
      AND NOT EXISTS(SELECT FROM pg_inherits WHERE d.oid IN(inhrelid,inhparent)) AS secured,
    (SELECT jsonb_agg(jsonb_build_object('command',polcmd,'permissive',polpermissive,'roles',polroles,
       'using',pg_get_expr(polqual,polrelid),'check',pg_get_expr(polwithcheck,polrelid))) FROM pg_policy WHERE polrelid=r.oid) AS policies,
    (SELECT jsonb_agg(jsonb_build_object('command',polcmd,'permissive',polpermissive,'roles',polroles,
       'using',pg_get_expr(polqual,polrelid),'check',pg_get_expr(polwithcheck,polrelid))) FROM pg_policy WHERE polrelid=d.oid) AS day_policies,
    (SELECT count(*)=1 AND bool_and(tgenabled='O' AND tgtype=85 AND tgfoid=to_regprocedure($4))
       FROM pg_trigger WHERE tgrelid=v.oid AND NOT tgisinternal) AS writes,
    (SELECT count(*)=2 AND bool_and(p.proowner=v.relowner AND NOT p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog'])
       FROM pg_proc p WHERE p.oid IN(to_regprocedure($4),to_regprocedure($5))) AS invoker_functions,
    (SELECT jsonb_agg(jsonb_build_object('command',polcmd,'permissive',polpermissive,'roles',polroles,
       'using',pg_get_expr(polqual,polrelid),'check',pg_get_expr(polwithcheck,polrelid))) FROM pg_policy WHERE polrelid=k.oid) AS lock_policies,
    k.relowner=r.relowner AND k.relkind='r' AND k.relrowsecurity AND k.relforcerowsecurity AND NOT k.relispartition
      AND NOT EXISTS(SELECT FROM pg_inherits WHERE k.oid IN(inhrelid,inhparent)) AND EXISTS
        (SELECT FROM pg_index i JOIN pg_attribute a ON a.attrelid=k.oid AND a.attname='tenant_id'
         WHERE i.indrelid=k.oid AND i.indisprimary AND i.indisvalid AND i.indnkeyatts=1 AND i.indkey[0]=a.attnum) AS lock_secured
    FROM pg_class v,pg_class r,pg_class d,pg_class k WHERE k.oid=to_regclass($6) AND v.oid=to_regclass($1) AND r.oid=to_regclass($2) AND d.oid=to_regclass($3)`,
    ['devicestatus','devicestatus_rows','devicestatus_days','devicestatus_write()','devicestatus_day_of(jsonb)','tenant_seal_lock'].map(n => namespace+'.'+n))).rows[0];
  const keyBinding = expression('tenant=(SELECT ' + keys[0].nspname + '.storage_tenant_key() AS storage_tenant_key)');
  // Hot rows and sealed days are both bound to the integer tenant key; the seal lock keeps the uuid.
  const keyPolicy = rows => Array.isArray(rows) && rows.length === 1 && rows[0].command === '*' &&
    rows[0].permissive === true && isDeepStrictEqual(rows[0].roles, ['0']) &&
    [rows[0].using, rows[0].check].every(e => expression(e).replace(/"/g, '') === keyBinding);
  if (!checked?.invoker || !checked.secured || !checked.lock_secured || !policy(checked.lock_policies) || !checked.writes ||
      !checked.invoker_functions || !keyPolicy(checked.policies) || !keyPolicy(checked.day_policies)) throw fail('sealed layout');
}
async function sealingRole (connection, namespace, mode, role) {
  const row = (await connection.query(`SELECT
    has_table_privilege(r.oid,$1,'SELECT') AND has_table_privilege(r.oid,$2,'SELECT') AS reads,
    has_any_column_privilege(r.oid,$1,'INSERT,UPDATE') OR has_any_column_privilege(r.oid,$2,'INSERT,UPDATE')
      OR has_table_privilege(r.oid,$1,'DELETE') OR has_table_privilege(r.oid,$2,'DELETE') AS mutates,
    has_table_privilege(r.oid,$1,'TRUNCATE,TRIGGER,REFERENCES') OR has_table_privilege(r.oid,$2,'TRUNCATE,TRIGGER,REFERENCES')
      OR has_any_column_privilege(r.oid,$2,'UPDATE') AS extra,
    has_column_privilege(r.oid,$1,'doc','INSERT') AND has_column_privilege(r.oid,$1,'day','INSERT') AND has_column_privilege(r.oid,$1,'resend_order','INSERT')
      AND has_table_privilege(r.oid,$1,'DELETE') AND has_column_privilege(r.oid,$2,'body','INSERT')
      AND has_column_privilege(r.oid,$2,'devices','INSERT') AND has_table_privilege(r.oid,$2,'DELETE') AS writes
    FROM pg_roles r WHERE rolname=coalesce($3,current_user)`, [namespace+'.devicestatus_rows',namespace+'.devicestatus_days',role])).rows[0];
  if (!row?.reads || row.extra || (mode === 'reader' ? row.mutates : !row.writes)) throw fail('sealed privileges');
}


function selected (catalogue, domain) {
  const migrations = catalogue?.migrations || [];
  return sealing.selected(catalogue) || migrations.some(m => (m.operation?.kind === 'lean-clinical-v1' && m.operation.domain === domain) || m.name === '0002_'+domain+'_resend_order' ||
    m.name === '0104_'+domain+'_clinical_time');
}

async function metadata (connection, { namespace, domain, mode = 'serving', catalogue, storageKeysNamespace, maintenanceErasure = false } = {}) {
  if (!NAME.test(namespace || '') || !['entries','treatments','devicestatus','profile'].includes(domain) ||
      !['reader','serving','restore'].includes(mode) || typeof maintenanceErasure !== 'boolean' || (maintenanceErasure && mode !== 'restore')) {
    throw new TypeError('Explicit clinical layout and role mode required');
  }
  if (catalogue?.migrations.some(m => m.operation?.kind === 'lean-clinical-v1' && m.operation.domain === domain)) {
    const binding = require('./lean-storage-binding');
    require('../migrations/catalogue').checkStorageBinding(namespace, storageKeysNamespace);
    await binding.verify(connection.query.bind(connection), namespace, domain, storageKeysNamespace);
    await require('./lean-storage-keys').admit(connection, storageKeysNamespace, mode === 'reader' ? 'reader' : 'writer', { maintenanceErasure });
    return binding.access(connection, { namespace, domain, storageKeysNamespace, mode });
  }
  const sealed = domain === 'devicestatus';
  const resend = (!catalogue || catalogue.migrations.some(m => m.name === '0002_'+domain+'_resend_order'));
  const table = namespace + '.' + domain;
  if (sealed) {
    await sealingSchema(connection,namespace);
    await sealingRole(connection,namespace,mode,null);
    const lock = (await connection.query(`SELECT has_table_privilege($1,'SELECT') AS reads,
      has_column_privilege($1,'tenant_id','INSERT') AND has_column_privilege($1,'tenant_id','UPDATE') AS locks,
      has_any_column_privilege($1,'INSERT,UPDATE') AS mutates, has_table_privilege($1,'DELETE') AS deletes,
      has_table_privilege($1,'TRUNCATE,TRIGGER,REFERENCES') AS extra`, [namespace+'.tenant_seal_lock'])).rows[0];
    if (!lock || lock.extra || (mode === 'reader' ? lock.reads || lock.mutates || lock.deletes :
      !lock.reads || !lock.locks || lock.deletes !== (mode === 'restore'))) throw fail('seal lock privileges');
  }
  const row = (await connection.query(`SELECT c.relkind IN ('r','p') AND c.relrowsecurity AND c.relforcerowsecurity AND NOT c.relispartition AS secured,
    (SELECT jsonb_agg(jsonb_build_object('command',polcmd,'permissive',polpermissive,'roles',polroles,
      'using',pg_get_expr(polqual,polrelid),'check',pg_get_expr(polwithcheck,polrelid))) FROM pg_policy WHERE polrelid=c.oid) AS policies,
    EXISTS(SELECT FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication))
      OR pg_has_role(current_user,c.relowner,'MEMBER') OR has_schema_privilege(c.relnamespace,'CREATE') AS elevated,
    has_table_privilege($1,'SELECT') AS reads,
    has_column_privilege($1,'doc','INSERT') AND has_column_privilege($1,'doc','UPDATE') AND
      has_column_privilege($1,'tenant_id','INSERT') AND has_column_privilege($1,'id_kind','INSERT') AND has_table_privilege($1,'DELETE') AS writes,
    has_any_column_privilege($1,'INSERT,UPDATE') OR has_table_privilege($1,'DELETE') AS mutates,
    has_table_privilege($1,'TRUNCATE,TRIGGER,REFERENCES') OR has_any_column_privilege($1,'REFERENCES') AS extra,
    EXISTS(SELECT FROM pg_attribute a JOIN pg_sequence s ON s.seqrelid=pg_get_serial_sequence($2,a.attname)::regclass
      WHERE a.attrelid=c.oid AND a.attname='resend_order' AND NOT a.attisdropped AND a.attnotnull
      AND a.atttypid='bigint'::regtype AND a.attidentity='d'
      AND NOT has_column_privilege(c.oid,a.attnum,CASE WHEN $3 THEN 'UPDATE' ELSE 'INSERT,UPDATE' END)
      AND NOT ($3 AND has_column_privilege($1,'resend_order','INSERT,UPDATE'))
      AND NOT has_sequence_privilege(s.seqrelid,'UPDATE')) AS immutable_witness
    FROM pg_class c WHERE c.oid=to_regclass($2)`, [table, sealed ? namespace+'.devicestatus_rows' : table, sealed])).rows[0];
  // Device status: sealingSchema checked the hot rows' tenant-key policy.
  if (!row || !row.secured || (!sealed && !policy(row.policies)) || row.elevated || row.extra || !row.reads ||
      (resend && !row.immutable_witness) || (mode === 'reader' ? row.mutates : !row.writes)) throw fail('layout or privileges');
}

module.exports = { metadata, selected, tenantPolicy: policy };
