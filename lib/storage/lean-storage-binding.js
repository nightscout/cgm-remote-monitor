'use strict';

const { MigrationError, checkStorageBinding } = require('../migrations/catalogue');

// The ledger checksum describes the layout in every installation. Verify its
// resolved OIDs so that changing the configured keys schema cannot silently
// repoint reads or admit an installation created with a different tenant map.
function tenantPolicy (row, namespace, domain, keysNamespace) {
  const fields = Object.keys(require('./lean-clinical-layout').labels[domain]).join(',');
  // pg_get_expr may omit a schema visible on the inspector's search_path.
  // verify() separately proves the function OIDs for both policy references.
  const canonical = expr => (expr || '').replaceAll('"', '').replaceAll(keysNamespace + '.storage_tenant_key(', 'storage_tenant_key(')
    .replaceAll(namespace + '.' + domain + '_lean_labels_valid(', domain + '_lean_labels_valid(').replace(/\s/g, '');
  const scope = '(tenant=(SELECTstorage_tenant_key()ASstorage_tenant_key))';
  return canonical(row.scope) === scope && canonical(row.checked) === '(' + scope + 'AND' + domain + '_lean_labels_valid(' + fields + '))';
}

async function verify (query, namespace, domain, storageKeysNamespace) {
  const rows = (await query(`WITH binding AS (
    SELECT to_regclass($1) AS physical, to_regclass($2) AS logical, to_regclass($3) AS tenants,
      to_regclass($4) AS labels, to_regprocedure($5) AS tenant_key, to_regprocedure($6) AS label, to_regprocedure($8) AS validates_labels
  )
  SELECT EXISTS (
    SELECT FROM pg_constraint k
    JOIN pg_attribute src ON src.attrelid=k.conrelid AND src.attname='tenant'
    JOIN pg_attribute dest ON dest.attrelid=k.confrelid AND dest.attname='tenant_key'
    WHERE k.contype='f' AND k.convalidated AND k.conrelid=physical AND k.confrelid=tenants
      AND k.conkey=ARRAY[src.attnum] AND k.confkey=ARRAY[dest.attnum]
  ) AS mapping,
  (SELECT array_agg(DISTINCT d.refobjid ORDER BY d.refobjid) FROM pg_rewrite r
    JOIN pg_depend d ON d.classid='pg_rewrite'::regclass AND d.objid=r.oid AND d.refclassid='pg_class'::regclass
    WHERE r.ev_class=logical AND r.rulename='_RETURN' AND d.refobjid<>logical) =
    ARRAY(SELECT unnest(ARRAY[physical,tenants,labels]::oid[]) ORDER BY 1) AS logical_reads,
  (SELECT count(*)=1 FROM pg_policy p WHERE p.polrelid=physical) AND
  EXISTS(SELECT FROM pg_policy p WHERE p.polrelid=physical AND p.polname=$7 AND
    p.polcmd='*' AND p.polpermissive AND p.polroles=ARRAY[0]::oid[] AND
    (SELECT count(DISTINCT d.refobjid) FROM pg_depend d WHERE d.classid='pg_policy'::regclass AND d.objid=p.oid
      AND d.refclassid='pg_proc'::regclass AND d.refobjid IN (tenant_key,validates_labels))=2) AS policy,
  (SELECT pg_get_expr(p.polqual,p.polrelid) FROM pg_policy p WHERE p.polrelid=physical AND p.polname=$7) AS scope,
  (SELECT pg_get_expr(p.polwithcheck,p.polrelid) FROM pg_policy p WHERE p.polrelid=physical AND p.polname=$7) AS checked,
  EXISTS(SELECT FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=validates_labels
    AND d.refclassid='pg_proc'::regclass AND d.refobjid=label) AS label_lookup,
  EXISTS(SELECT FROM pg_attrdef a JOIN pg_attribute col ON col.attrelid=a.adrelid AND col.attnum=a.adnum
    JOIN pg_depend d ON d.classid='pg_attrdef'::regclass AND d.objid=a.oid AND d.refclassid='pg_proc'::regclass
    WHERE a.adrelid=physical AND col.attname='tenant' AND d.refobjid=tenant_key) AS default_key
  FROM binding`, [
    namespace + '.' + domain + '_rows', namespace + '.' + domain,
    storageKeysNamespace + '.storage_tenant_keys', storageKeysNamespace + '.storage_labels',
    storageKeysNamespace + '.storage_tenant_key()', storageKeysNamespace + '.storage_label(text,integer)',
    domain + '_tenant_isolation', namespace + '.' + domain + '_lean_labels_valid(' +
      (domain === 'entries' ? 'integer,integer,integer' : 'integer,integer') + ')'
  ])).rows;
  if (!rows[0]?.mapping || !rows[0].logical_reads || !rows[0].policy || !rows[0].label_lookup || !rows[0].default_key ||
      !tenantPolicy(rows[0], namespace, domain, storageKeysNamespace)) {
    throw new MigrationError('MIG_STORAGE_KEYS_BINDING', 'the clinical layout does not reference the configured storage keys');
  }
}

function writeColumns (domain, mode) {
  const columns = require('./lean-clinical-codec').columns[domain];
  if (!columns || !['reader','serving','restore','load'].includes(mode)) throw new TypeError('Explicit lean domain and mode required');
  if (mode === 'reader') return { insert: [], update: [] };
  const mutable = columns.filter(c => c !== '_id');
  const insert = ['tenant', 'object_id', ...mutable];
  // load: the cohort history load inserts only (C6(3)); it never updates or deletes a row.
  const update = mode === 'load' ? [] : mutable.slice();
  return { insert, update };
}

function domainFunctions (schema, domain) {
  const argTypes = Object.keys(require('./lean-clinical-layout').labels[domain]).map(() => 'integer').join(',');
  return ['iso_ms(bigint)', 'instant_ms(jsonb)', 'labels_valid(' + argTypes + ')']
    .map(signature => schema + '.' + domain + '_lean_' + signature);
}

function grants ({ namespace, storageKeysNamespace, domain, role, mode }) {
  checkStorageBinding(namespace, storageKeysNamespace);
  const keys = require('./lean-storage-keys');
  const statements = keys.grants({ namespace: storageKeysNamespace, role, mode: mode === 'reader' ? 'reader' : 'writer' });
  const schema = keys.quote(namespace);
  const backing = schema + '."' + domain + '_rows"';
  const { insert, update } = writeColumns(domain, mode);
  statements.push('GRANT EXECUTE ON FUNCTION ' + domainFunctions(schema, domain).join(', ') + ' TO ' + keys.quote(role));
  // load (lib/tenant-archive/import.js, initial mode): it reads and inserts the backing rows and never the view.
  if (mode === 'load') {
    statements.push('GRANT SELECT, INSERT(' + insert.join(',') + ') ON ' + backing + ' TO "' + role + '"');
    return statements;
  }
  statements.push('GRANT SELECT ON ' + schema + '."' + domain + '", ' + backing + ' TO "' + role + '"');
  if (insert.length) statements.push('GRANT INSERT(' + insert.join(',') + '), UPDATE(' + update.join(',') +
    '), DELETE ON ' + backing + ' TO "' + role + '"');
  return statements;
}

async function access (connection, { namespace, storageKeysNamespace, domain, mode }) {
  checkStorageBinding(namespace, storageKeysNamespace);
  const { insert, update } = writeColumns(domain, mode);
  const name = namespace + '.' + domain;
  const row = (await connection.query(`SELECT v.relkind='v' AND 'security_invoker=true'=ANY(v.reloptions) AS invoker,
    c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity AND v.relowner=c.relowner AND NOT pg_has_role(c.relowner,'MEMBER')
      AND NOT EXISTS(SELECT FROM pg_inherits WHERE c.oid IN(inhrelid,inhparent))
      AND NOT has_schema_privilege(c.relnamespace,'CREATE')
      AND NOT EXISTS(SELECT FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)) AS secured,
    EXISTS(SELECT FROM pg_attribute a JOIN pg_sequence s ON s.seqrelid=pg_get_serial_sequence($2,a.attname)::regclass
      WHERE a.attrelid=c.oid AND a.attname='resend_order' AND NOT a.attisdropped AND a.attnotnull
      AND a.atttypid='bigint'::regtype AND a.attidentity='d' AND NOT has_sequence_privilege(s.seqrelid,'UPDATE')) AS witness,
    (SELECT count(*)=cardinality($5::text[]) AND bool_and(NOT p.prosecdef AND p.proowner=c.relowner AND has_function_privilege(p.oid,'EXECUTE'))
      FROM pg_proc p WHERE p.oid=ANY(ARRAY(SELECT to_regprocedure(f) FROM unnest($5::text[]) f))) AS helpers,
    has_table_privilege(v.oid,'SELECT') AND has_table_privilege(c.oid,'SELECT') AS reads,
    has_table_privilege(c.oid,'DELETE') AS deletes,
    has_table_privilege(c.oid,'TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege(c.oid,'REFERENCES')
      OR has_any_column_privilege(v.oid,'INSERT,UPDATE,REFERENCES') OR has_table_privilege(v.oid,'DELETE,TRUNCATE,REFERENCES,TRIGGER') AS extra,
    (SELECT bool_and(has_column_privilege(c.oid,a.attnum,'INSERT')=(a.attname=ANY($3))
       AND has_column_privilege(c.oid,a.attnum,'UPDATE')=(a.attname=ANY($4))) FROM pg_attribute a
       WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS writes
    FROM pg_class v, pg_class c WHERE v.oid=to_regclass($1) AND c.oid=to_regclass($2)`,
    [name, name + '_rows', insert, update, domainFunctions(namespace, domain)])).rows[0];
  if (!row?.invoker || !row.secured || !row.helpers || row.witness !== (domain === 'treatments') || !row.reads || row.deletes !== (mode !== 'reader') || row.extra || !row.writes) {
    throw new Error('Unsafe lean clinical storage privileges');
  }
}

module.exports = { verify, grants, access };
