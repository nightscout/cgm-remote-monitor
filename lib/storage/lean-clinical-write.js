'use strict';

const codec = require('./lean-clinical-codec');
const layout = require('./lean-clinical-layout');
const keyIndex = require('./treatment-key-index');
const { functions } = require('./lean-storage-keys');
const { decodeDocument } = require('./postgres-identity');

module.exports = function leanClinicalWrite (connection, domain, options) {
  const { namespace, storageKeysNamespace } = options;
  const cfg = { domain, namespace, storageKeysNamespace };
  const keys = functions(storageKeysNamespace);
  const logical = layout.logicalProjection({ ...cfg, rowAlias: 'backing' });
  const rows = '"' + namespace + '"."' + domain + '_rows"';
  const table = namespace + '.' + domain + '_rows';
  const view = '"' + namespace + '"."' + domain + '"';
  const labels = layout.labels[domain];
  const columns = codec.columns[domain].map(c => c === '_id' ? 'tagged_id' : c);
  const mutable = columns.filter(c => c !== 'tagged_id');
  const assignments = mutable.map(c => c + '=p.' + c);
  // Expose only projected columns to the filter. The caller orders and limits its
  // selection before locking those physical rows, leaving shared dictionaries unlocked.
  const locked = '(SELECT r AS packed FROM ' + rows + ' r) AS row_source CROSS JOIN LATERAL (' +
    'SELECT visible.*, backing.extras AS stored_extras FROM (SELECT (row_source.packed).*) backing' +
    ' CROSS JOIN LATERAL (' + logical + ') visible) AS subject';

  async function payload (documents) {
    const encoded = documents.map(doc => codec.encode(domain, doc));
    const unique = new Map();
    for (const r of encoded) for (const [col, kind] of Object.entries(labels)) {
      if (r[col] !== null) unique.set(JSON.stringify([kind, r[col]]), [kind, r[col]]);
    }
    // Allocate the tenant and each distinct label before DML. PostgreSQL's STABLE RLS
    // lookups must see the committed-to-this-transaction dictionary in a newer statement.
    const { rows: mapped } = await connection.query(
      'WITH binding AS MATERIALIZED (SELECT ' + keys.ensureTenantKey + '() AS tenant)' +
      ' SELECT binding.tenant, x.v->>0 AS kind, x.v->>1 AS label, CASE WHEN x.v IS NOT NULL THEN ' +
      keys.internLabel + '(x.v->>0,x.v->>1) END AS id FROM binding' +
      ' LEFT JOIN jsonb_array_elements($1::jsonb) x(v) ON true ORDER BY x.v', [JSON.stringify([...unique.values()].sort())]);
    const ids = new Map(mapped.filter(r => r.id !== null).map(r => [JSON.stringify([r.kind, r.label]), r.id]));
    for (const r of encoded) {
      r.tagged_id = '\\x' + r._id.toString('hex');
      delete r._id;
      for (const [col, kind] of Object.entries(labels)) if (r[col] !== null) {
        const id = ids.get(JSON.stringify([kind, r[col]]));
        if (!Number.isInteger(id)) throw new Error('Missing lean storage label');
        r[col] = id;
      }
    }
    return JSON.stringify(encoded);
  }

  const input = 'jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x(v,ord)' +
    ' CROSS JOIN LATERAL jsonb_populate_record(NULL::' + rows + ', x.v) AS p';
  const insert = 'INSERT INTO ' + rows + ' AS t (tenant, ' + columns.join(', ') + ') SELECT ' + keys.tenantKey +
    '(), ' + columns.map(c => 'p.' + c).join(', ') + ' FROM ' + input + ' ORDER BY x.ord';
  const tenant = 't.tenant=' + keys.tenantKey + '()';
  const time = domain === 'entries'
    ? 'coalesce(t.date, "' + namespace + '".entries_lean_window_time(t.extras->\'date\'))::text'
    : 'coalesce(t.created_at_text, "' + namespace + '".treatments_lean_iso_ms(t.created_ms), "' + namespace + '".treatments_lean_window_time(t.extras->\'created_at\')) COLLATE "C"';
  const tagged = (kind, id) => `CASE WHEN ${kind}='objectid' THEN decode('01'||${id},'hex') ELSE decode('00','hex')||convert_to(${id},'UTF8') END`;

  async function insertRows (encoded, timed, cls) {
    const docs = encoded.map(decodeDocument);
    const data = await payload(docs);
    if (cls) {
      const set = mutable.map(c => c + '=EXCLUDED.' + c).join(', ');
      const keyParts = alias => cls === '_id' ? [alias + 'tagged_id'] : keyIndex.leanExpressions(table, cls, alias);
      const target = cls === '_id' ? '(tenant,tagged_id)' : keyIndex.conflictTarget(cls, table);
      const sql = 'WITH incoming AS MATERIALIZED (SELECT p.*,x.ord FROM ' + input + '), applied AS (' +
        'INSERT INTO ' + rows + ' AS t (tenant,' + columns.join(', ') + ') SELECT ' + keys.tenantKey +
        '(), ' + columns.join(', ') + ' FROM incoming ORDER BY ord ON CONFLICT ' + target + ' DO UPDATE SET ' + set +
        ' RETURNING t.*, (t.xmax<>0) AS matched, ' + (timed ? time : 'NULL::text') + ' AS window_time)' +
        ' SELECT a.tagged_id, a.matched, a.window_time,i.ord FROM applied a JOIN incoming i ON ROW(' +
        keyParts('a.').join(', ') + ') IS NOT DISTINCT FROM ROW(' + keyParts('i.').join(', ') + ')';
      return connection.query(sql, [data]);
    }
    return connection.query('WITH inserted AS (' + insert + ' RETURNING ' + (timed ? time : 'NULL::text') + ' AS w)' +
      ' SELECT count(*) AS n,min(' + (domain === 'entries' ? 'w::bigint' : 'w') + ')::text AS lowest,bool_or(w IS NULL) AS any_null FROM inserted', [data]);
  }

  async function replace (row, exempt, timed) {
    const data = await payload([decodeDocument(row)]);
    return connection.query('UPDATE ' + rows + ' AS t SET ' + assignments.join(', ') + (exempt ? ',key_exempt=true' : '') +
      ' FROM ' + input + ' WHERE ' + tenant + ' AND t.tagged_id=p.tagged_id AND EXISTS (SELECT FROM ' + view +
      ' v WHERE v.id_kind=$2 AND v."_id"=$3 AND v.doc IS DISTINCT FROM $4::jsonb) RETURNING ' +
      (timed ? time : 'NULL::text') + ' AS window_time', [data, row.id_kind, row.doc._id, JSON.stringify(row.doc)]);
  }

  // Keep untouched extras inside PostgreSQL. Re-encoding a jsonb value through the pg
  // driver's JS parser could round an unfamiliar field or an out-of-contract old number.
  async function patch (matched, change, exempt, timed, history) {
    const dirty = matched.filter(row => row.changed);
    if (!dirty.length) return [];
    const docs = dirty.map(row => {
      const retained = { ...row.typed_doc };
      for (const name of change.removed) delete retained[name];
      const doc = { ...retained, ...change.values };
      if (history) doc.srvModified = Number(row.next_stamp);
      return decodeDocument({ id_kind: row.id_kind, doc });
    });
    const data = await payload(docs);
    const set = assignments.filter(s => !s.startsWith('extras='));
    set.push("extras=NULLIF((coalesce(t.extras,'{}') - $2::text[]) || coalesce(p.extras,'{}'), '{}'::jsonb)");
    if (exempt) set.push('key_exempt=true');
    const changed = await connection.query('UPDATE ' + rows + ' AS t SET ' + set.join(', ') + ' FROM ' + input +
      ' WHERE ' + tenant + ' AND t.tagged_id=p.tagged_id RETURNING ' + (timed ? time : 'NULL::text') +
      ' AS window_time', [data, [...new Set([...change.removed, ...Object.keys(change.values)])]]);
    if (changed.rowCount !== dirty.length) throw new Error('Lean clinical patch lost a locked row');
    return changed.rows;
  }
  async function exemptHolder (cls, doc) {
    const terms = alias => keyIndex.keyExpressions(cls).map(e => e.replaceAll('(doc -> ', '(' + alias + '.doc -> ')).join(', ');
    const predicate = keyIndex.predicate(cls).replaceAll('(doc -> ', '(v.doc -> ').replace('NOT key_exempt', 'NOT v.key_exempt');
    await connection.query('UPDATE ' + rows + ' AS t SET key_exempt=true FROM ' + view + ' AS v, (SELECT $1::jsonb AS doc) w' +
      ' WHERE ' + tenant + ' AND t.tenant=v.lean_tenant AND t.tagged_id=v.lean_tagged_id AND ' + predicate +
      ' AND ROW(' + terms('v') + ') IS NOT DISTINCT FROM ROW(' + terms('w') + ')', [JSON.stringify(doc)]);
  }
  const deleteIdentity = 'e.tenant=' + keys.tenantKey + '() AND e.tagged_id=' + tagged('t.id_kind', 't."_id"');
  return { rows, table, locked, deleteIdentity, payload, insertRows, replace, patch, exemptHolder };
};
