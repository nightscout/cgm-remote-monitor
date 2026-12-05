'use strict';

// Import one tenant's archive into a live multitenant database (coordinator
// ruling 2026-11-27, "Import modes"). The caller supplies a checked-out client
// of an identity holding ordinary-deployment-grants insertionGrants mode
// 'load' (initial mode: reads and inserts only; the cohort history load's
// migration login, C6(3)) or mode 'restore' (window mode also deletes the
// window), plus clock SELECT(tenant_id,last_stamp), UPDATE(last_stamp) and the
// writer-driven pending grant: NOSUPERUSER, NOBYPASSRLS, no index removal, no
// table lock. Everything runs in one transaction under the tenant's
// row-level-security binding, so a
// failure at any point leaves nothing behind and no successful receipt.
//
//   initial   the tenant's clinical store must be empty. A rerun with the
//             same archive finds the same content and changes nothing; a
//             different archive or other data refuses. Never deletes.
//   window    the archive's window [from, to): stage and validate first, take
//             the tenant fence, then delete and replace that window only
//             (profile and food whole), in the same transaction.
//
// Steps: verify every checksum; take the tenant replacement lock
// (tenant-lock, exclusive form, never waiting) and the seal lock; COPY each
// file into a session-local staging table (./copy.js); validate; intern labels
// and insert with the installation's keys; device status before the hot
// horizon is written already sealed with core's encoder
// (devicestatus-days.encode, the seal job's own), recent days hot; raise the
// tenant clock to the newest imported server stamp; mark the evaluator pending.
const zlibCodec = require('./codec');
const format = require('./format');
const { copyInto } = require('./copy');
const days = require('../storage/devicestatus-days');
const sealing = require('../storage/devicestatus-sealing');
const rules = require('../tenant-registry/rules');

const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const LIMIT = 8640000000000000;
const FETCH = 20000;
// Repeated identities a refusal lists in the receipt.
const LISTED = 100;
const fail = format.fail;

function names (namespaces) {
  const out = {};
  for (const kind of [...format.DOMAINS, 'storageKeys', 'clock']) {
    const value = namespaces && namespaces[kind];
    if (!NAME.test(value || '') || value.startsWith('pg_') || value === 'public') throw fail('IMPORT_NAMESPACE', kind);
    out[kind] = '"' + value + '"';
  }
  return out;
}

// The archive's lean identity column (format.js, lane M's) is the round-3
// catalogue's object_id: the 12-byte ObjectId (record-identity-parity). S0-doc §5.
const target = col => col === 'tagged_id' ? 'object_id' : col;

// Session-local staging tables: the archive's columns with the target's types,
// labels as text. Column names come from core's encoding, never the archive.
async function stagingTypes (client, n, domain) {
  if (format.ENCODING_OF[domain] !== 'lean-clinical-v1') return { ord: 'bigint', id_kind: 'text', doc: 'jsonb' };
  const cols = format.columns(domain).slice(1);
  const { rows } = await client.query(`SELECT attname, format_type(atttypid, atttypmod) AS type FROM pg_attribute
    WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped`, [n[domain] + '."' + domain + '_rows"']);
  const types = new Map(rows.map(r => [r.attname, r.type]));
  if (domain === 'entries' && types.get('date') !== 'double precision') throw fail('IMPORT_LAYOUT', 'entries.date');
  const labels = format.labels(domain);
  const out = { ord: 'bigint' };
  for (const col of cols) {
    const type = Object.hasOwn(labels, col) ? 'text' : types.get(target(col));
    if (!type) throw fail('IMPORT_LAYOUT', domain + '.' + col);
    out[col] = type;
  }
  return out;
}

function rowText (domain, alias, side, n) {
  if (format.ENCODING_OF[domain] !== 'lean-clinical-v1') {
    // Stored device status has no id_kind column: every row is an ObjectId.
    const kind = side === 'target' && domain === 'devicestatus' ? "'objectid'" : alias + '.id_kind';
    return kind + " || ':' || " + alias + '.doc::text';
  }
  const labels = format.labels(domain);
  const parts = format.columns(domain).slice(1).map(col => {
    if (side === 'target' && Object.hasOwn(labels, col)) return n.storageKeys + ".storage_label('" + labels[col] + "', " + alias + '.' + col + ')';
    if (col === 'tagged_id') return 'encode(' + alias + '.' + (side === 'target' ? 'object_id' : 'tagged_id') + ', \'hex\')';
    return alias + '."' + col + '"::text';
  });
  return parts.map(p => "coalesce(" + p + ", '\\N')").join(" || '|' || ");
}
const SUM = text => `SELECT count(*)::text AS n, coalesce(sum(('x' || substr(md5(${text}), 1, 15))::bit(60)::bigint), 0)::text AS s`;
const nodeSum = text => BigInt('0x' + require('node:crypto').createHash('md5').update(text).digest('hex').slice(0, 15));

async function importArchive (client, dir, options) {
  const { tenant, mode, consumer, controls = {}, log = () => {} } = options;
  const n = names(options.namespaces);
  if (!['initial', 'window'].includes(mode)) throw fail('IMPORT_MODE');
  const timings = {};
  let mark = performance.now();
  const lap = name => { const now = performance.now(); timings[name] = (now - mark) / 1000; mark = now; };
  const { manifest, sha256, contentSha256 } = options.verified || await format.verify(dir, { tenant });
  if ((mode === 'window') !== (manifest.window !== null)) throw fail('IMPORT_MODE_ARCHIVE');
  const window = manifest.window;
  if (window && manifest.refused.count) throw fail('IMPORT_WINDOW_REFUSED', { refused: manifest.refused.count });
  if (window && (manifest.version === 1 || manifest.source?.coverage !== 'typed-scan')) {
    throw fail('IMPORT_WINDOW_COVERAGE_UNKNOWN');
  }
  lap('verifySeconds');

  const q = (sql, values) => client.query(sql, values);
  await q('BEGIN');
  try {
    await q("SELECT set_config('app.current_tenant_id', $1, true)", [tenant]);
    await q("SET LOCAL extra_float_digits = 3");
    const fence = (await q('SELECT /* tenant-import-fence */ pg_try_advisory_xact_lock($1::bigint) AS held', [rules.lockKey(tenant)])).rows[0];
    if (!fence || fence.held !== true) throw fail('IMPORT_FENCE_BUSY');
    const walStart = (await q('SELECT pg_current_wal_lsn()::text AS lsn')).rows[0].lsn;
    const clockRows = (await q('SELECT last_stamp::text FROM ' + n.clock + '.tenant_write_clock WHERE tenant_id=$1 FOR UPDATE', [tenant])).rows;
    if (clockRows.length !== 1) throw fail('IMPORT_CLOCK_MISSING');
    const lastStamp = Number(clockRows[0].last_stamp);
    await q('SELECT ' + n.storageKeys + '.ensure_storage_tenant_key()');
    const keyOf = n.storageKeys + '.storage_tenant_key()';
    const ds = n.devicestatus;
    await q('INSERT INTO ' + ds + '.tenant_seal_lock (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING', [tenant]);
    await q('SELECT FROM ' + ds + '.tenant_seal_lock WHERE tenant_id=$1 FOR UPDATE', [tenant]);
    const horizon = (await q("SELECT ((statement_timestamp() AT TIME ZONE 'UTC') - interval '" + sealing.HOT_MS / 1000 + " seconds')::date::text AS day")).rows[0].day;
    const sequence = (await q("SELECT pg_get_serial_sequence($1, 'resend_order') AS s", [JSON.parse(ds) + '.devicestatus_rows'])).rows[0].s;
    if (!sequence) throw fail('IMPORT_LAYOUT', 'devicestatus resend_order');
    lap('admitSeconds');

    // Stage.
    const staged = {};
    for (const domain of format.DOMAINS) {
      const d = manifest.domains[domain];
      const types = await stagingTypes(client, n, domain);
      const table = 'tenant_import_' + domain;
      await q('CREATE TEMP TABLE ' + table + ' (' + Object.entries(types).map(([c, t]) => '"' + c + '" ' + t).join(', ') + ') ON COMMIT DROP');
      const began = performance.now();
      const rows = await copyInto(client, table, d.columns, zlibCodec.reader(require('node:path').join(dir, d.file)));
      if (rows !== d.rows) throw fail('IMPORT_COPY_COUNT', domain);
      // v1 encoded an otherwise valid fractional date in extras and left its
      // time-indexed column empty. Bring it into the shared typed representation.
      if (domain === 'entries' && manifest.version === 1) {
        await q(`UPDATE ${table} SET date = (extras->>'date')::double precision, extras = nullif(extras - 'date', '{}'::jsonb)
          WHERE date IS NULL AND CASE WHEN jsonb_typeof(extras->'date') = 'number'
          THEN abs((extras->>'date')::numeric) <= ${LIMIT} ELSE false END`);
      }
      await q('ANALYZE ' + table);
      staged[domain] = { table, rows, copySeconds: (performance.now() - began) / 1000 };
    }
    lap('stageSeconds');
    const stagingBytes = Number((await q('SELECT coalesce(sum(pg_total_relation_size(c.oid)),0)::text AS b FROM pg_class c WHERE c.relnamespace = pg_my_temp_schema()')).rows[0].b);

    // Validate: one record per identity within the archive, whatever its day.
    // A refusal lists the repeated ids (at most LISTED) for the receipt.
    for (const domain of format.DOMAINS) {
      const { table } = staged[domain];
      const lean = format.ENCODING_OF[domain] === 'lean-clinical-v1';
      const key = lean ? 'tagged_id' : "id_kind, doc->>'_id'";
      const id = lean ? "encode(tagged_id, 'hex')" : "doc->>'_id'";
      const { rows } = await q('SELECT ' + id + ' AS id, count(*) OVER ()::int AS n FROM ' + table + ' GROUP BY ' + key + ' HAVING count(*) > 1 ORDER BY 1 LIMIT ' + LISTED);
      if (rows.length) throw fail('IMPORT_DUPLICATE_IDENTITY', { domain, identities: rows[0].n, ids: rows.map(r => r.id) });
    }
    // record-identity-parity, id-kind-number-removed: a lean identity is a
    // 12-byte ObjectId (the catalogue's CHECK); refuse any other before writing.
    for (const domain of ['entries', 'treatments']) {
      const { rows } = await q('SELECT encode(tagged_id, \'hex\') AS id, count(*) OVER ()::int AS n FROM ' + staged[domain].table +
        ' WHERE tagged_id IS NULL OR octet_length(tagged_id) <> 12 ORDER BY 1 LIMIT ' + LISTED);
      if (rows.length) throw fail('IMPORT_IDENTITY', { domain, code: 'IDENTITY_UNSUPPORTED', identities: rows[0].n, ids: rows.map(r => r.id) });
    }
    const dsIdentifiers = (await q(`SELECT count(*)::int AS n FROM (SELECT 1 FROM ${staged.devicestatus.table} WHERE jsonb_typeof(doc->'identifier')='string'
      AND doc->>'identifier' <> '' GROUP BY doc->>'identifier' HAVING count(*) > 1) d`)).rows[0].n;
    if (dsIdentifiers) throw fail('IMPORT_DUPLICATE_IDENTIFIER', { domain: 'devicestatus', identifiers: dsIdentifiers });
    lap('validateSeconds');

    // Initial import: empty target, or the same content already imported.
    if (mode === 'initial') {
      const present = await targetCounts(q, n, tenant, keyOf);
      if (Object.values(present).some(count => count > 0)) {
        const same = await sameContent(q, n, staged, tenant, keyOf);
        if (!same) throw fail('IMPORT_TARGET_NOT_EMPTY', present);
        await q('ROLLBACK');
        lap('digestSeconds');
        return { mode, manifestSha256: sha256, contentSha256, already: true, rows: Object.fromEntries(format.DOMAINS.map(d => [d, staged[d].rows])), timings };
      }
    }

    // Window repair: delete the window first, in this transaction.
    const deleted = {};
    if (mode === 'window' && controls.skipWindowDelete) {
      // Red control only: replace by identity instead of by window, so a record
      // deleted at the source stays. Never reachable from the command line.
      for (const domain of ['entries', 'treatments']) {
        deleted[domain] = (await q('DELETE FROM ' + n[domain] + '."' + domain + '_rows" WHERE tenant=' + keyOf + ' AND object_id IN (SELECT tagged_id FROM ' + staged[domain].table + ')')).rowCount;
      }
      deleted.devicestatus = (await q('DELETE FROM ' + ds + '.devicestatus_rows WHERE tenant=' + keyOf + " AND day >= $1::date AND object_id IN (SELECT decode(doc->>'_id', 'hex') FROM " + staged.devicestatus.table + ')', [horizon])).rowCount;
      for (const domain of ['activity', 'profile', 'food']) {
        deleted[domain] = (await q('DELETE FROM ' + n[domain] + '."' + domain + "\" WHERE tenant_id=$1 AND (id_kind, \"_id\") IN (SELECT id_kind, doc->>'_id' FROM " + staged[domain].table + ')', [tenant])).rowCount;
      }
    } else if (mode === 'window') {
      const { from, to } = window;
      deleted.entries = (await q('DELETE FROM ' + n.entries + '.entries_rows WHERE tenant=' + keyOf + ' AND "date" >= $1 AND "date" < $2', [from, to])).rowCount;
      deleted.treatments = (await q('DELETE FROM ' + n.treatments + '.treatments_rows WHERE tenant=' + keyOf + ' AND (flags & 1) <> 0 AND created_ms >= $1 AND created_ms < $2', [from, to])).rowCount;
      // devicestatus-created-at-canonical: canonical created_at text orders as its instant.
      deleted.devicestatus = (await q('DELETE FROM ' + ds + '.devicestatus_rows WHERE tenant=' + keyOf + ' AND day >= $1::date AND created_at >= $2 AND created_at < $3',
        [horizon, new Date(from).toISOString(), new Date(to).toISOString()])).rowCount;
      const activity = (await q('SELECT id_kind, "_id", created_at FROM ' + n.activity + '.activity WHERE tenant_id=$1 AND created_at >= $2 AND created_at < $3',
        [tenant, new Date(from - 14 * 3600000).toISOString(), new Date(to + 14 * 3600000).toISOString()])).rows
        .filter(r => { const ms = Date.parse(r.created_at); return Number.isFinite(ms) && ms >= from && ms < to; });
      deleted.activity = 0;
      for (const r of activity) deleted.activity += (await q('DELETE FROM ' + n.activity + '.activity WHERE tenant_id=$1 AND id_kind=$2 AND "_id"=$3', [tenant, r.id_kind, r._id])).rowCount;
      deleted.profile = (await q('DELETE FROM ' + n.profile + '.profile WHERE tenant_id=$1', [tenant])).rowCount;
      deleted.food = (await q('DELETE FROM ' + n.food + '.food WHERE tenant_id=$1', [tenant])).rowCount;
    }
    lap('deleteSeconds');

    // Lean domains: intern labels in their own statement, then insert.
    const labelCounts = {};
    for (const domain of ['entries', 'treatments']) {
      const { table } = staged[domain];
      const labels = format.labels(domain);
      const cols = format.columns(domain).slice(1);
      const map = table + '_labels';
      const distinct = Object.entries(labels).map(([col, kind]) => "SELECT DISTINCT '" + kind + "'::text AS kind, \"" + col + '" AS value FROM ' + table + ' WHERE "' + col + '" IS NOT NULL').join(' UNION ');
      await q('CREATE TEMP TABLE ' + map + ' ON COMMIT DROP AS SELECT kind, value, ' + n.storageKeys + '.intern_storage_label(kind, value) AS id FROM (' + distinct + ') x');
      labelCounts[domain] = Number((await q('SELECT count(*)::text AS n FROM ' + map)).rows[0].n);
      const select = cols.map(col => Object.hasOwn(labels, col) ? 'l_' + col + '.id' : 's."' + col + '"');
      const joins = Object.entries(labels).map(([col, kind]) => ' LEFT JOIN ' + map + ' l_' + col + " ON l_" + col + ".kind='" + kind + "' AND l_" + col + '.value=s."' + col + '"').join('');
      await q('INSERT INTO ' + n[domain] + '."' + domain + '_rows" (tenant, ' + cols.map(c => '"' + target(c) + '"').join(', ') + ') SELECT ' + keyOf + ', ' + select.join(', ') +
        ' FROM ' + table + ' s' + joins + ' ORDER BY s.ord');
    }
    for (const domain of ['profile', 'food', 'activity']) {
      await q('INSERT INTO ' + n[domain] + '."' + domain + '" (tenant_id, id_kind, doc) SELECT $1, id_kind, doc FROM ' + staged[domain].table + ' ORDER BY ord', [tenant]);
    }
    lap('insertSeconds');

    // Device status: recent days hot, closed days sealed.
    const dayOf = ds + ".devicestatus_day_of(doc->'created_at')";
    // tenant comes from the column default (the bound tenant's key).
    const hot = (await q('INSERT INTO ' + ds + '.devicestatus_rows (doc, day) SELECT doc, ' + dayOf +
      ' FROM ' + staged.devicestatus.table + ' WHERE ' + dayOf + ' >= $1::date ORDER BY ord', [horizon])).rowCount;
    lap('hotSeconds');
    const replaceOnly = mode === 'window' && controls.skipWindowDelete
      ? new Set((await q("SELECT id_kind || ':' || (doc->>'_id') AS k FROM " + staged.devicestatus.table)).rows.map(r => r.k)) : null;
    const sealed = await writeSealedDays({ q, ds, tenant, keyOf, horizon, sequence, staged: staged.devicestatus.table, dayOf, window: mode === 'window' ? window : null, replaceOnly, log });
    lap('sealSeconds');

    // An identity may appear once for the tenant, hot or sealed (the view's write
    // trigger checks this for ordinary writes; this import bypasses the view).

    // On window repair this finds an imported id that a retained row (hot, or a
    // sealed member outside the window) already holds; the refusal lists them.
    const doubled = (await q(`WITH s AS (SELECT DISTINCT ON (1) decode(doc->>'_id', 'hex') AS t, doc->>'_id' AS id FROM ${staged.devicestatus.table} ORDER BY 1),
      stored AS (SELECT r.object_id AS t FROM ${ds}.devicestatus_rows r WHERE r.tenant=${keyOf}
        UNION ALL SELECT i FROM ${ds}.devicestatus_days d, unnest(d.ids) i WHERE d.tenant=${keyOf})
      SELECT s.id, count(*) OVER ()::int AS n FROM s JOIN (SELECT stored.t FROM stored JOIN s ON s.t = stored.t GROUP BY stored.t HAVING count(*) > 1) x ON x.t = s.t
      ORDER BY 1 LIMIT ${LISTED}`)).rows;
    if (doubled.length) throw fail('IMPORT_DUPLICATE_IDENTITY', { domain: 'devicestatus', identities: doubled[0].n, ids: doubled.map(r => r.id) });

    // Counts as the product stores them.
    const after = await targetCounts(q, n, tenant, keyOf);
    if (mode === 'initial') {
      for (const domain of format.DOMAINS) if (after[domain] !== staged[domain].rows) throw fail('IMPORT_COUNT', { domain, staged: staged[domain].rows, stored: after[domain] });
    }
    lap('checkSeconds');

    // The tenant clock stays at or above every stored server stamp.
    let floor = 0;
    for (const domain of format.DOMAINS) {
      const { table } = staged[domain];
      const sql = format.ENCODING_OF[domain] === 'lean-clinical-v1'
        ? 'SELECT greatest(max(srv_modified), max(srv_created))::text AS m FROM ' + table
        : "SELECT ceil(greatest(max(CASE WHEN jsonb_typeof(doc->'srvModified')='number' THEN (doc->>'srvModified')::numeric END), max(CASE WHEN jsonb_typeof(doc->'srvCreated')='number' THEN (doc->>'srvCreated')::numeric END)))::text AS m FROM " + table;
      const m = Number((await q(sql)).rows[0].m);
      if (Number.isFinite(m) && m > floor) floor = m;
    }
    if (floor >= LIMIT) throw fail('IMPORT_CLOCK_RANGE');
    const stamp = Math.max(lastStamp + (mode === 'window' ? 1 : 0), floor);
    if (stamp !== lastStamp) {
      const updated = await q('UPDATE ' + n.clock + '.tenant_write_clock SET last_stamp=$2 WHERE tenant_id=$1 AND last_stamp=$3', [tenant, stamp, lastStamp]);
      if (updated.rowCount !== 1) throw fail('IMPORT_CLOCK_FLOOR');
    }
    let pending = null;
    if (consumer) {
      const writer = require('../writer-driven');
      const binding = writer.binding({ namespace: consumer.namespace, consumer: consumer.consumer });
      pending = await writer.mark(q, binding, tenant, { floor: stamp, at: Date.now() });
    }
    const walEnd = (await q('SELECT pg_current_wal_lsn()::text AS lsn')).rows[0].lsn;
    const walBytes = Number((await q('SELECT pg_wal_lsn_diff($1::pg_lsn, $2::pg_lsn)::text AS b', [walEnd, walStart])).rows[0].b);
    lap('floorSeconds');
    if (controls.failBeforeCommit) throw fail('IMPORT_CONTROL_ABORT');
    await q('COMMIT');
    lap('commitSeconds');
    return { mode, manifestSha256: sha256, contentSha256, already: false, window, horizon,
      rows: Object.fromEntries(format.DOMAINS.map(d => [d, staged[d].rows])), stored: after, deleted, labels: labelCounts,
      devicestatus: { hot, sealedDays: sealed.days, sealedDocuments: sealed.documents, foldedDays: sealed.folded },
      clock: { before: lastStamp, after: stamp }, pending: pending === null ? null : Boolean(pending), stagingBytes, walBytes,
      copySeconds: Object.fromEntries(format.DOMAINS.map(d => [d, staged[d].copySeconds])), timings };
  } catch (error) {
    await q('ROLLBACK').catch(() => {});
    throw error;
  }
}

async function targetCounts (q, n, tenant, keyOf) {
  const one = async sql => Number((await q(sql, [tenant])).rows[0].n);
  const lean = async domain => Number((await q('SELECT count(*)::text AS n FROM ' + n[domain] + '."' + domain + '_rows" WHERE tenant=' + keyOf)).rows[0].n);
  return {
    entries: await lean('entries'),
    treatments: await lean('treatments'),
    devicestatus: Number((await q('SELECT ((SELECT count(*) FROM ' + n.devicestatus + '.devicestatus_rows WHERE tenant=' + keyOf + ') + (SELECT coalesce(sum(count),0) FROM ' +
      n.devicestatus + '.devicestatus_days WHERE tenant=' + keyOf + '))::text AS n')).rows[0].n),
    profile: await one('SELECT count(*)::text AS n FROM ' + n.profile + '.profile WHERE tenant_id=$1'),
    food: await one('SELECT count(*)::text AS n FROM ' + n.food + '.food WHERE tenant_id=$1'),
    activity: await one('SELECT count(*)::text AS n FROM ' + n.activity + '.activity WHERE tenant_id=$1')
  };
}

// Same content: per domain, the count and an order-free sum of row digests, computed
// the same way over the staging table and the stored rows (sealed members in Node).
async function sameContent (q, n, staged, tenant, keyOf) {
  for (const domain of format.DOMAINS) {
    const stage = (await q(SUM(rowText(domain, 's', 'stage', n)) + ' FROM ' + staged[domain].table + ' s')).rows[0];
    let target;
    if (domain === 'devicestatus') {
      const hot = (await q(SUM(rowText(domain, 'r', 'target', n)) + ' FROM ' + n.devicestatus + '.devicestatus_rows r WHERE r.tenant=' + keyOf)).rows[0];
      let count = BigInt(hot.n), sum = BigInt(hot.s);
      const { rows } = await q('SELECT body FROM ' + n.devicestatus + '.devicestatus_days WHERE tenant=' + keyOf);
      for (const row of rows) for (const m of days.decode(row.body)) { count++; sum += nodeSum(m.id_kind + ':' + m.text); }
      target = { n: String(count), s: String(sum) };
    } else {
      const from = format.ENCODING_OF[domain] === 'lean-clinical-v1'
        ? n[domain] + '."' + domain + '_rows" r WHERE r.tenant=' + keyOf
        : n[domain] + '."' + domain + '" r WHERE r.tenant_id=$1';
      target = (await q(SUM(rowText(domain, 'r', 'target', n)) + ' FROM ' + from, format.ENCODING_OF[domain] === 'lean-clinical-v1' ? [] : [tenant])).rows[0];
    }
    if (stage.n !== target.n || stage.s !== target.s) return false;
  }
  return true;
}

// Closed days, written already sealed. Members come from the staging table in day
// and source order; resend order comes from the product's sequence (nextval, granted
// as USAGE to the restore identity). In a window repair each closed day the window
// touches is folded: its sealed body and any hot rows of that day are read, members
// outside the window kept with their resend order, the window's members replaced.
async function writeSealedDays ({ q, ds, keyOf, horizon, sequence, staged, dayOf, window, replaceOnly, log }) {
  const DAY = 86400000;
  const affected = [];
  if (window) {
    for (let ms = Math.floor(window.from / DAY) * DAY; ms < window.to; ms += DAY) {
      const day = new Date(ms).toISOString().slice(0, 10);
      if (day < horizon) affected.push(day);
    }
  }
  const inWindow = text => {
    if (!window) return false;
    const ms = Date.parse(JSON.parse(text).created_at);
    return Number.isFinite(ms) && ms >= window.from && ms < window.to;
  };
  let daysWritten = 0, documents = 0, folded = 0;
  async function writeDay (day, incoming) {
    let kept = [];
    if (window && affected.includes(day)) {
      folded++;
      const old = await q('DELETE FROM ' + ds + '.devicestatus_days WHERE tenant=' + keyOf + ' AND day=$1::date RETURNING body', [day]);
      const hotRows = await q('DELETE FROM ' + ds + '.devicestatus_rows WHERE tenant=' + keyOf + " AND day=$1::date RETURNING 'objectid' AS id_kind, doc::text AS text, resend_order::text AS resend_order", [day]);
      kept = [...(old.rows.length ? days.decode(old.rows[0].body) : []), ...hotRows.rows]
        .filter(m => replaceOnly ? !replaceOnly.has(m.id_kind + ':' + JSON.parse(m.text)._id) : !inWindow(m.text));
    }
    const members = [...kept, ...incoming];
    if (!members.length) return;
    const seen = new Set();
    for (const m of members) {
      const key = m.id_kind + ':' + JSON.parse(m.text)._id;
      if (seen.has(key)) throw fail('IMPORT_DUPLICATE_IDENTITY', { domain: 'devicestatus', day });
      seen.add(key);
    }
    const sealedDay = days.encode(members);
    const check = days.decode(sealedDay.body);
    if (check.length !== sealedDay.members.length || check.some((m, i) => m.text !== sealedDay.members[i].text || m.id_kind !== sealedDay.members[i].id_kind ||
      m.resend_order !== String(sealedDay.members[i].resend_order))) throw fail('IMPORT_SEAL_VERIFY', day);
    await q('INSERT INTO ' + ds + '.devicestatus_days (tenant, day, body, ids, identifiers, devices, max_srv_modified, min_srv_modified, count) VALUES (' + keyOf +
      ', $1::date, $2, $3::bytea[], $4::text[], $5::text[], $6, $7, $8)', [day, sealedDay.body, sealedDay.ids, sealedDay.identifiers, sealedDay.devices, sealedDay.maxSrvModified, sealedDay.minSrvModified, sealedDay.count]);
    daysWritten++;
    documents += incoming.length;
  }
  const pendingAffected = () => affected.slice();
  let remaining = pendingAffected();
  const flushAffectedBefore = async day => {
    while (remaining.length && (day === null || remaining[0] < day)) await writeDay(remaining.shift(), []);
    if (day !== null && remaining[0] === day) remaining.shift();
  };
  const literal = value => "'" + String(value).replaceAll("'", "''") + "'";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(horizon)) throw fail('IMPORT_HORIZON');
  await q('DECLARE tenant_import_sealed NO SCROLL CURSOR FOR SELECT day::text AS day, id_kind, text, nextval(' + literal(sequence) + '::regclass)::text AS resend_order FROM (SELECT ' +
    dayOf + ' AS day, id_kind, doc::text AS text, ord FROM ' + staged + ' WHERE ' + dayOf + " < '" + horizon + "'::date ORDER BY 1, ord) x");
  let current = null, members = [];
  for (;;) {
    const { rows } = await q('FETCH ' + FETCH + ' FROM tenant_import_sealed');
    for (const row of rows) {
      if (row.day !== current) {
        if (current !== null) { await flushAffectedBefore(current); await writeDay(current, members); }
        current = row.day; members = [];
      }
      members.push({ id_kind: row.id_kind, text: row.text, resend_order: row.resend_order });
    }
    if (rows.length < FETCH) break;
  }
  if (current !== null) { await flushAffectedBefore(current); await writeDay(current, members); }
  await flushAffectedBefore(null);
  await q('CLOSE tenant_import_sealed');
  log({ sealedDays: daysWritten });
  return { days: daysWritten, documents, folded };
}

module.exports = { importArchive, targetCounts };
