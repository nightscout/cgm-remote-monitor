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
async function sealingSchema (connection, namespace) {
  const checked = (await connection.query(`SELECT
    v.relkind='v' AND 'security_invoker=true'=ANY(v.reloptions) AS invoker,
    v.relowner=r.relowner AND r.relowner=b.relowner AND b.relkind='r' AND b.relrowsecurity AND b.relforcerowsecurity
      AND NOT b.relispartition AND NOT EXISTS(SELECT FROM pg_inherits WHERE b.oid IN(inhrelid,inhparent)) AS secured,
    (SELECT jsonb_agg(jsonb_build_object('command',polcmd,'permissive',polpermissive,'roles',polroles,
       'using',pg_get_expr(polqual,polrelid),'check',pg_get_expr(polwithcheck,polrelid))) FROM pg_policy WHERE polrelid=b.oid) AS policies,
    (SELECT count(*)=1 AND bool_and(tgenabled='O' AND tgtype=85 AND tgfoid=to_regprocedure($4))
       FROM pg_trigger WHERE tgrelid=v.oid AND NOT tgisinternal) AS writes,
    EXISTS (SELECT FROM pg_trigger WHERE tgrelid=r.oid AND tgname='devicestatus_forget_member' AND tgfoid=to_regprocedure($5)) AS removes,
    (SELECT count(*)=3 AND bool_and(p.proowner=v.relowner AND NOT p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog'])
       FROM pg_proc p WHERE p.oid IN(to_regprocedure($4),to_regprocedure($5),to_regprocedure($6))) AS invoker_functions,
    (SELECT jsonb_agg(jsonb_build_object('command',polcmd,'permissive',polpermissive,'roles',polroles,
       'using',pg_get_expr(polqual,polrelid),'check',pg_get_expr(polwithcheck,polrelid))) FROM pg_policy WHERE polrelid=k.oid) AS lock_policies,
    k.relowner=r.relowner AND k.relkind='r' AND k.relrowsecurity AND k.relforcerowsecurity AND NOT k.relispartition
      AND NOT EXISTS(SELECT FROM pg_inherits WHERE k.oid IN(inhrelid,inhparent)) AND EXISTS
        (SELECT FROM pg_index i JOIN pg_attribute a ON a.attrelid=k.oid AND a.attname='tenant_id'
         WHERE i.indrelid=k.oid AND i.indisprimary AND i.indisvalid AND i.indnkeyatts=1 AND i.indkey[0]=a.attnum) AS lock_secured
    FROM pg_class v,pg_class r,pg_class b,pg_class k WHERE k.oid=to_regclass($7) AND v.oid=to_regclass($1) AND r.oid=to_regclass($2) AND b.oid=to_regclass($3)`,
    ['devicestatus','devicestatus_rows','devicestatus_day','devicestatus_write()','devicestatus_forget_member()','devicestatus_seal_day()','tenant_seal_lock'].map(n => namespace+'.'+n))).rows[0];
  if (!checked?.invoker || !checked.secured || !checked.lock_secured || !policy(checked.lock_policies) || !checked.writes || !checked.removes || !checked.invoker_functions || !policy(checked.policies)) throw fail('sealed layout');
}
async function sealingRole (connection, namespace, mode, role) {
  const row = (await connection.query(`SELECT
    has_table_privilege(r.oid,$1,'SELECT') AND has_table_privilege(r.oid,$2,'SELECT') AS reads,
    has_any_column_privilege(r.oid,$1,'INSERT,UPDATE') OR has_any_column_privilege(r.oid,$2,'INSERT,UPDATE')
      OR has_table_privilege(r.oid,$1,'DELETE') OR has_table_privilege(r.oid,$2,'DELETE') AS mutates,
    has_table_privilege(r.oid,$1,'TRUNCATE,TRIGGER,REFERENCES') OR has_table_privilege(r.oid,$2,'TRUNCATE,TRIGGER,REFERENCES') AS extra,
    has_column_privilege(r.oid,$1,'received_ms','INSERT') AS restores,
    has_column_privilege(r.oid,$1,'doc','INSERT') AND has_column_privilege(r.oid,$1,'block_id','UPDATE')
      AND has_table_privilege(r.oid,$1,'DELETE') AND has_column_privilege(r.oid,$2,'body','UPDATE')
      AND has_table_privilege(r.oid,$2,'DELETE') AS writes
    FROM pg_roles r WHERE rolname=coalesce($3,current_user)`, [namespace+'.devicestatus_rows',namespace+'.devicestatus_day',role])).rows[0];
  if (!row?.reads || row.extra || row.restores !== (mode === 'restore') ||
      (mode === 'reader' ? row.mutates : !row.writes)) throw fail('sealed privileges');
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
  const row = (await connection.query(`SELECT c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity AND NOT c.relispartition AS secured,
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
      AND a.atttypid='bigint'::regtype AND a.attidentity='d' AND NOT has_column_privilege(c.oid,a.attnum,'INSERT,UPDATE')
      AND NOT has_sequence_privilege(s.seqrelid,'UPDATE')) AS immutable_witness
    FROM pg_class c WHERE c.oid=to_regclass($2)`, [table, sealed ? namespace+'.devicestatus_rows' : table])).rows[0];
  if (!row || !row.secured || !policy(row.policies) || row.elevated || row.extra || !row.reads ||
      (resend && !row.immutable_witness) || (mode === 'reader' ? row.mutates : !row.writes)) throw fail('layout or privileges');
}

module.exports = { metadata, selected, tenantPolicy: policy };
