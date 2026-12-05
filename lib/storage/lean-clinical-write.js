'use strict';

const codec = require('./lean-clinical-codec');
const layout = require('./lean-clinical-layout');
const { functions } = require('./lean-storage-keys');
const { decodeDocument } = require('./postgres-identity');

module.exports = function leanClinicalWrite (connection, domain, options) {
  const { namespace, storageKeysNamespace } = options;
  const cfg = { domain, namespace, storageKeysNamespace };
  const keys = functions(storageKeysNamespace);
  const logical = layout.logicalProjection({ ...cfg, rowAlias: 'backing' });
  const rows = '"' + namespace + '"."' + domain + '_rows"';
  const view = '"' + namespace + '"."' + domain + '"';
  const labels = layout.labels[domain];
  const columns = codec.columns[domain].map(c => c === '_id' ? 'object_id' : c);
  const mutable = columns.filter(c => c !== 'object_id');
  const assignments = mutable.map(c => c + '=p.' + c);
  // Expose only projected columns to the filter. The caller orders and limits its
  // selection before locking those physical rows, leaving shared dictionaries unlocked.
  // seek: an optional predicate over the physical row `r` that the caller's
  // filter implies (postgres-filter compileLeanSeek). The filter itself tests
  // the rebuilt row through the packed composite, which the planner cannot
  // turn into an index condition; without a seek every row of the table the
  // tenant can see is read and rebuilt to test it.
  const lockedWhere = seek => '(SELECT r AS packed FROM ' + rows + ' r' + (seek ? ' WHERE ' + seek : '') +
    ') AS row_source CROSS JOIN LATERAL (' +
    'SELECT visible.*, backing.extras AS stored_extras FROM (SELECT (row_source.packed).*) backing' +
    ' CROSS JOIN LATERAL (' + logical + ') visible) AS subject';
  const locked = lockedWhere(null);

  // Remembered only once the issuing transaction commits. A connection that cannot say when it
  // commits (afterCommit runs at once outside a clock transaction) remembers nothing.
  function remember (view, issued) {
    if (typeof connection.afterCommit !== 'function') return;
    let queued = false;
    try { connection.afterCommit(() => { if (queued) options.labelKeys.remember(view, issued); }); } catch { return; }
    queued = true;
  }

  async function payload (documents) {
    const encoded = documents.map(doc => codec.encode(domain, doc));
    const unique = new Map();
    for (const r of encoded) for (const [col, kind] of Object.entries(labels)) {
      if (r[col] !== null) unique.set(JSON.stringify([kind, r[col]]), [kind, r[col]]);
    }
    // Allocate the tenant and each distinct label before DML. PostgreSQL's STABLE RLS
    // lookups must see the committed-to-this-transaction dictionary in a newer statement.
    // Labels this tenant's service already holds for the current lifecycle generation are not
    // asked again (options.labelKeys); a label it has not seen is interned as before.
    const known = options.labelKeys?.view() || null;
    const ids = new Map(), unseen = [];
    for (const [text, pair] of unique) {
      const id = known?.labels.get(text);
      if (id === undefined) unseen.push(pair); else ids.set(text, id);
    }
    if (!known?.tenantKey || unseen.length) {
      const { rows: mapped } = await connection.query(
        'WITH binding AS MATERIALIZED (SELECT ' + keys.ensureTenantKey + '() AS tenant)' +
        ' SELECT binding.tenant, x.v->>0 AS kind, x.v->>1 AS label, CASE WHEN x.v IS NOT NULL THEN ' +
        keys.internLabel + '(x.v->>0,x.v->>1) END AS id FROM binding' +
        ' LEFT JOIN jsonb_array_elements($1::jsonb) x(v) ON true ORDER BY x.v', [JSON.stringify(unseen.sort())]);
      const issued = new Map(mapped.filter(r => r.id !== null).map(r => [JSON.stringify([r.kind, r.label]), r.id]));
      for (const [text, id] of issued) ids.set(text, id);
      if (known && issued.size === unseen.length) remember(known, issued);
    }
    for (const r of encoded) {
      r.object_id = '\\x' + r._id.toString('hex');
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
  // The resident window mark is whole milliseconds: a fractional date's floor
  // is a lower bound of it (fractional-epoch-date).
  const time = domain === 'entries'
    ? 'floor(t.date)::bigint::text'
    : '"' + namespace + '".treatments_lean_iso_ms(t.created_ms) COLLATE "C"';

  async function insertRows (encoded, timed) {
    const data = await payload(encoded.map(decodeDocument));
    return connection.query('WITH inserted AS (' + insert + ' RETURNING ' + (timed ? time : 'NULL::text') + ' AS w)' +
      ' SELECT count(*) AS n,min(' + (domain === 'entries' ? 'w::bigint' : 'w') + ')::text AS lowest,bool_or(w IS NULL) AS any_null FROM inserted', [data]);
  }

  // S1 (resend-match-declared-typed-key): one entry inserted unless its
  // (date, type) is held, by the unique index alone: no read before it and
  // no compiled filter. Answers the window time when inserted, or null when
  // another row holds the key (the caller merges into that row). A held
  // _id still raises on the primary key, which this arbiter does not cover.
  async function insertKeyed (row, timed) {
    if (domain !== 'entries') throw new TypeError('Only entries carry a unique resend key');
    const data = await payload([decodeDocument(row)]);
    const result = await connection.query(insert + ' ON CONFLICT (tenant, date, type) DO NOTHING RETURNING ' +
      (timed ? time : 'NULL::text') + ' AS w', [data]);
    return result.rowCount ? { inserted: true, window: result.rows[0].w } : { inserted: false };
  }

  async function replace (row, timed) {
    const data = await payload([decodeDocument(row)]);
    return connection.query('UPDATE ' + rows + ' AS t SET ' + assignments.join(', ') +
      // Correlated on the physical key: the guard reads the target row only.
      ' FROM ' + input + ' WHERE ' + tenant + ' AND t.object_id=p.object_id AND EXISTS (SELECT FROM ' + view +
      ' v WHERE v.lean_tenant=t.tenant AND v.lean_object_id=t.object_id AND v.doc IS DISTINCT FROM $2::jsonb) RETURNING ' +
      (timed ? time : 'NULL::text') + ' AS window_time', [data, JSON.stringify(row.doc)]);
  }

  // Keep untouched extras inside PostgreSQL. Re-encoding a jsonb value through the pg
  // driver's JS parser could round an unfamiliar field or an out-of-contract old number.
  async function patch (matched, change, timed, history) {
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
    const changed = await connection.query('UPDATE ' + rows + ' AS t SET ' + set.join(', ') + ' FROM ' + input +
      ' WHERE ' + tenant + ' AND t.object_id=p.object_id RETURNING ' + (timed ? time : 'NULL::text') +
      ' AS window_time', [data, [...new Set([...change.removed, ...Object.keys(change.values)])]]);
    if (changed.rowCount !== dirty.length) throw new Error('Lean clinical patch lost a locked row');
    return changed.rows;
  }
  // t is a locked selection carrying the physical key (lean_object_id). A key
  // rebuilt from its text form goes through functions PostgreSQL does not mark
  // leakproof, so under row security it cannot be an index condition and the
  // delete read every row the tenant holds to join it.
  const deleteIdentity = 'e.tenant=' + keys.tenantKey + '() AND e.object_id=t.lean_object_id';
  return { rows, locked, lockedWhere, deleteIdentity, payload, insertRows, insertKeyed, replace, patch };
};
