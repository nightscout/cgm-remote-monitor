'use strict';
// Catalogue leakproof lint (S4 phase 0; leakproof-btree-lookups, proposed).
//
// For every table under FORCE ROW LEVEL SECURITY it reads, from the catalogue only:
//   L1 policy-lead     the column the policy binds leads no b-tree index: every lookup except by primary key
//                      reads all tenants' rows (a scan whose cost grows with unrelated tenants).
//   L2 index-ops       an index key column whose operator family has no leakproof search operator: under row
//                      security that index can serve no lookup except through the policy's own qual.
//   L3 predicate-ops   a non-leakproof operator applied to a column in a WHERE/ON qual of a SQL-standard function,
//                      a view, or a serving statement that reads such a table (it can never be an index condition).
//   L4 text-bodies     a procedural (non-SQL-standard) function that names such a table and uses an array
//                      operator or a row comparison in its text (text-matched, not parsed).
// Operators come from the stored parse trees (`:opno`), because pg_depend records no dependency on built-in
// (pinned) operators. A finding whose key is in the allow-list file names its ruling and does not fail.
//
//   node leakproof-lint.cjs --db=<admin uri> [--install] [--variant=freeze|labels-btree|red-func|red-gin[,...]]
//        [--statements=<file.json: [{sha,text}]>] [--allow=<file.json>] [--json=<out>]
// --install creates the freeze catalogues in that (empty, *test*) database first; it is not timed.
// Exit 1 when any finding is not allowed.

const fs = require('node:fs');
const path = require('node:path');
const R = path.resolve(__dirname, '../../..');
const app = name => require(path.join(R, name));
const pg = require('pg');

const args = Object.fromEntries(process.argv.slice(2).map(a => a.replace(/^--/, '').split(/=(.*)/s)).map(([k, v]) => [k, v === undefined ? true : v]));
const DB = args.db;
if (!DB || !/test/.test(new URL(DB).pathname)) throw new Error('--db=<admin uri of a disposable *test* database> required');
const VARIANT = args.variant || 'freeze';
const NS = { keys: 'nsdemo_storagekeys', entries: 'nsdemo_entries', treatments: 'nsdemo_treatments', devicestatus: 'nsdemo_devicestatus', clock: 'nsdemo_clock' };

// Serving shapes read from source that the cohort sweep does not drive (device-status by-id lookups).
const SOURCE_STATEMENTS = [
  { sha: 'devicestatus-days.js:132', text: `SELECT tenant, day FROM "${NS.devicestatus}".devicestatus_days WHERE (day = ANY($1::date[]) AND ids && $2::bytea[])` },
  { sha: 'devicestatus-days.js:134', text: `SELECT tenant, day FROM "${NS.devicestatus}".devicestatus_days WHERE ids && $1::bytea[]` }
];

async function install (admin) {
  const { run } = app('lib/migrations/postgres');
  await run('up', { direct: true, connectionString: DB, namespace: NS.keys, catalogue: app('lib/storage/lean-storage-keys').catalogue });
  for (const d of ['entries', 'treatments']) await run('up', { direct: true, connectionString: DB, namespace: NS[d], catalogue: app('migrations/candidates/postgres-' + d + '-lean-v1.json'), storageKeysNamespace: NS.keys });
  await run('up', { direct: true, connectionString: DB, namespace: NS.devicestatus, catalogue: app('migrations/candidates/postgres-devicestatus-socket-order-v1.json'), storageKeysNamespace: NS.keys });
  await run('up', { direct: true, connectionString: DB, namespace: NS.clock, catalogue: app('migrations/candidates/postgres-write-clock-v1.json') });
}
const VARIANTS = {
  freeze: [],
  // P1 from probes.cjs: unique b-tree (tenant_id, kind, value) instead of the composite hash exclusion.
  'labels-btree': require('./probes.cjs').PROBES['labels-btree'].sql(NS),
  // Red controls: `&&` on devicestatus_days.ids used as a lookup.
  'red-func': [`CREATE FUNCTION "${NS.devicestatus}".s4p0_red_lookup(wanted bytea) RETURNS SETOF date LANGUAGE sql STABLE BEGIN ATOMIC SELECT day FROM "${NS.devicestatus}".devicestatus_days WHERE ids && ARRAY[wanted]; END`],
  'red-gin': [`CREATE INDEX s4p0_red_ids ON "${NS.devicestatus}".devicestatus_days USING gin (ids)`]
};

// ---------------------------------------------------------------- node-tree reading
function blockEnd (s, i) {               // s[i] is '{' or '(' ; returns the index after its match
  const open = s[i], close = open === '{' ? '}' : ')';
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (c === '\\') { j++; continue; }
    if (c === '{' || c === '(') depth++;
    else if (c === '}' || c === ')') { depth--; if (depth === 0) { if (c !== close) throw new Error('unbalanced node tree'); return j + 1; } }
  }
  throw new Error('unterminated node tree');
}
function fieldValue (node, name) {        // the value of :name inside one node's text
  const at = node.indexOf(':' + name + ' ');
  if (at < 0) return null;
  let i = at + name.length + 2;
  if (node[i] === '{' || node[i] === '(') return node.slice(i, blockEnd(node, i));
  const m = /^[^\s})]*/.exec(node.slice(i));
  return m[0];
}
function childNodes (list) {              // the top-level {..} items of a "( {..} {..} )" list
  const out = [];
  for (let i = 1; i < list.length - 1; i++) if (list[i] === '{') { const e = blockEnd(list, i); out.push(list.slice(i, e)); i = e - 1; }
  return out;
}
const tag = node => (/^\{([A-Z_]+)/.exec(node) || [])[1];
function columnish (node) {
  const t = tag(node);
  if (t === 'VAR') return true;
  if (t === 'RELABELTYPE' || t === 'COLLATEEXPR') return columnish(fieldValue(node, 'arg') || '');
  if (t === 'ROWEXPR') { const a = childNodes(fieldValue(node, 'args') || '()'); return a.length > 0 && a.every(columnish); }
  return false;
}
function allNodes (s, tags) {
  const out = [];
  const re = new RegExp('\\{(' + tags.join('|') + ') ', 'g');
  let m;
  while ((m = re.exec(s))) out.push(s.slice(m.index, blockEnd(s, m.index)));
  return out;
}
function quals (tree) {                   // every WHERE / JOIN ... ON qual subtree
  const out = [];
  const re = /:quals \{/g;
  let m;
  while ((m = re.exec(tree))) { const i = m.index + 7; out.push(tree.slice(i, blockEnd(tree, i))); }
  return out;
}
const relids = tree => new Set([...tree.matchAll(/:relid (\d+)/g)].map(m => Number(m[1])));

function predicateOps (tree, ops) {       // non-leakproof operators on columns in quals
  const found = [];
  for (const q of quals(tree)) {
    for (const node of allNodes(q, ['OPEXPR', 'SCALARARRAYOPEXPR'])) {
      const op = ops.get(Number(fieldValue(node, 'opno')));
      if (!op || op.leakproof || !op.boolean) continue;
      const args = childNodes(fieldValue(node, 'args') || '()');
      const cols = args.filter(columnish);
      if (!cols.length) continue;
      // A jsonb column can hold no index that serves a lookup here (every jsonb operator fails L2), so a
      // predicate whose only column operands are jsonb is a residual filter: reported, not failing.
      const jsonb = cols.every(a => tag(a) === 'VAR' && Number(fieldValue(a, 'vartype')) === 3802);
      found.push((jsonb ? 'residual ' : '') + op.label);
    }
  }
  return [...new Set(found)];
}

// ---------------------------------------------------------------- the lint
async function lint (client, statements) {
  const t0 = process.hrtime.bigint();
  const ops = new Map((await client.query(`SELECT o.oid, o.oprname || '(' || format_type(o.oprleft, NULL) || ',' || format_type(o.oprright, NULL) || ') ' || p.proname AS label,
    p.proleakproof AS leakproof, o.oprresult = 'bool'::regtype AS boolean FROM pg_operator o JOIN pg_proc p ON p.oid = o.oprcode`)).rows.map(r => [Number(r.oid), r]));
  const tables = new Map((await client.query(`SELECT c.oid, quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relrowsecurity AND c.relforcerowsecurity AND c.relkind IN ('r','p') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'`)).rows.map(r => [Number(r.oid), r.name]));
  const oids = [...tables.keys()];
  const findings = [];
  const add = (kind, object, detail, operator) => findings.push({ kind, object, detail, operator: operator || null, key: [kind, object, operator || ''].join('|') });

  // L1: the policy's bound column(s) must lead a b-tree index.
  const policies = (await client.query(`SELECT polrelid, polname, polqual::text AS qual FROM pg_policy WHERE polrelid = ANY($1::oid[])`, [oids])).rows;
  const leads = (await client.query(`SELECT i.indrelid, i.indkey[0] AS lead, a.amname FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_am a ON a.oid = ic.relam
    WHERE i.indrelid = ANY($1::oid[])`, [oids])).rows;
  for (const p of policies) {
    if (!p.qual) continue;
    const bound = new Set();
    for (const node of allNodes(p.qual, ['OPEXPR'])) for (const a of childNodes(fieldValue(node, 'args') || '()')) {
      const v = tag(a) === 'RELABELTYPE' ? fieldValue(a, 'arg') : a;
      if (tag(v || '') === 'VAR') bound.add(Number(fieldValue(v, 'varattno')));
    }
    const served = leads.some(l => Number(l.indrelid) === Number(p.polrelid) && l.amname === 'btree' && bound.has(Number(l.lead)));
    if (!served) add('L1 policy-lead', tables.get(Number(p.polrelid)), `policy ${p.polname} binds column(s) ${[...bound].join(',')} that lead no b-tree index`);
  }

  // L2: index key columns with no leakproof search operator.
  const keys = (await client.query(`SELECT i.indexrelid::regclass::text AS index, i.indrelid, a.amname, k.ord, k.attnum, opc.opcname,
      bool_or(p.proleakproof) AS any_leakproof, string_agg(DISTINCT o.oprname || ' ' || p.proname, ', ') AS operators
    FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey::int2[], i.indclass::oid[]) WITH ORDINALITY k(attnum, opclass, ord)
    JOIN pg_opclass opc ON opc.oid = k.opclass JOIN pg_am a ON a.oid = opc.opcmethod
    JOIN pg_amop ao ON ao.amopfamily = opc.opcfamily AND ao.amoppurpose = 's' AND ao.amoplefttype = opc.opcintype
    JOIN pg_operator o ON o.oid = ao.amopopr JOIN pg_proc p ON p.oid = o.oprcode
    WHERE i.indrelid = ANY($1::oid[]) AND k.ord <= i.indnkeyatts
    GROUP BY 1, 2, 3, 4, 5, 6`, [oids])).rows;
  for (const k of keys) if (!k.any_leakproof) add('L2 index-ops', k.index, `${k.amname} key ${k.ord} (${k.attnum === 0 ? 'expression' : 'column ' + k.attnum}, ${k.opcname}) on ${tables.get(Number(k.indrelid))}: no leakproof operator among ${k.operators}`, k.opcname);

  // L3: SQL-standard functions and views that read such a table.
  const bodies = (await client.query(`SELECT 'function ' || p.oid::regprocedure::text AS object, p.prosqlbody::text AS tree, NULL::text AS src FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.prosqlbody IS NOT NULL AND n.nspname NOT IN ('pg_catalog','information_schema')
    UNION ALL SELECT 'view ' || c.oid::regclass::text, r.ev_action::text, NULL FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class
      JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'v' AND n.nspname NOT IN ('pg_catalog','information_schema')
    UNION ALL SELECT 'function ' || p.oid::regprocedure::text, NULL, p.prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_language l ON l.oid = p.prolang WHERE p.prosqlbody IS NULL AND l.lanname NOT IN ('internal','c') AND n.nspname NOT IN ('pg_catalog','information_schema')`)).rows;
  const names = [...tables.values()].map(n => n.split('.').pop().replace(/"/g, ''));
  for (const b of bodies) {
    if (b.tree) {
      if (![...relids(b.tree)].some(id => tables.has(id))) continue;
      for (const op of predicateOps(b.tree, ops)) add(op.startsWith('residual ') ? 'I3 residual-jsonb' : 'L3 predicate-ops', b.object, 'non-leakproof column predicate in a qual', op.replace(/^residual /, ''));
    } else if (b.src) {
      const named = names.filter(n => new RegExp('\\b' + n + '\\b').test(b.src));
      const hits = [...new Set([...b.src.matchAll(/(&&|@>|<@|\bROW\s*\()/g)].map(m => m[1].replace(/\s+/g, '')))];
      if (named.length && hits.length) add('L4 text-bodies', b.object, `names ${named.join(', ')} and uses ${hits.join(' ')} (text-matched)`, hits.join(' '));
    }
  }

  // L3: serving statements, compiled into temporary SQL-standard functions (parsed only, never run).
  let compiled = 0;
  // Only data statements are linted (transaction control and the tenant binding carry no predicate).
  statements = statements.filter(x => /^\s*(SELECT|WITH|INSERT|UPDATE|DELETE)\b/i.test(x.text) && !/set_config\(/.test(x.text));
  for (const [i, s] of statements.entries()) {
    await client.query('SAVEPOINT lint_s');
    try {
      await client.query('PREPARE s4lint AS ' + s.text);
      const types = (await client.query(`SELECT parameter_types::text[] AS t FROM pg_prepared_statements WHERE name = 's4lint'`)).rows[0].t;
      await client.query('DEALLOCATE s4lint');
      const fn = 'pg_temp.s4lint_' + i;
      await client.query(`CREATE FUNCTION ${fn}(${types.join(', ')}) RETURNS void LANGUAGE sql BEGIN ATOMIC ${s.text}; END`);
      const tree = (await client.query(`SELECT prosqlbody::text AS tree FROM pg_proc WHERE oid = '${fn}(${types.join(', ')})'::regprocedure`)).rows[0].tree;
      compiled++;
      if ([...relids(tree)].some(id => tables.has(id))) for (const op of predicateOps(tree, ops)) add(op.startsWith('residual ') ? 'I3 residual-jsonb' : 'L3 predicate-ops', 'statement ' + s.sha, 'non-leakproof column predicate in a qual', op.replace(/^residual /, ''));
      await client.query('RELEASE SAVEPOINT lint_s');
    } catch (e) {
      await client.query('ROLLBACK TO SAVEPOINT lint_s');
      add('L0 uncompiled', 'statement ' + s.sha, String(e.message).slice(0, 160));
    }
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { ms, tables: [...tables.values()], statements: statements.length, compiled, findings };
}

(async () => {
  const admin = new pg.Client({ connectionString: DB });
  await admin.connect();
  if (args.install) {
    await install(admin);
    for (const v of VARIANT.split(',')) {
      if (!VARIANTS[v]) throw new Error('unknown variant ' + v + ' (known: ' + Object.keys(VARIANTS).join(', ') + ')');
      for (const sql of VARIANTS[v]) await admin.query(sql);
    }
  }
  const statements = [...SOURCE_STATEMENTS, ...(args.statements ? JSON.parse(fs.readFileSync(args.statements, 'utf8')) : [])];
  const allow = args.allow ? JSON.parse(fs.readFileSync(args.allow, 'utf8')) : [];
  await admin.query('BEGIN');
  const result = await lint(admin, statements);
  await admin.query('ROLLBACK');
  await admin.end();
  for (const f of result.findings) { const a = allow.find(x => x.key === f.key); f.allowed = a ? a.ruling : f.kind.startsWith('I') ? 'information: not a lookup' : null; }
  const failing = result.findings.filter(f => !f.allowed);
  console.log(`leakproof lint (${VARIANT}): ${result.tables.length} FORCE-RLS tables, ${result.compiled}/${result.statements} statements compiled, ${result.findings.length} findings (${failing.length} not allowed), ${result.ms.toFixed(0)} ms`);
  for (const f of result.findings) console.log(`  ${f.allowed ? 'allowed' : 'FAIL   '} ${f.kind}  ${f.object}  ${f.operator || ''}  ${f.detail}${f.allowed ? '  [' + f.allowed + ']' : ''}`);
  if (args.json) fs.writeFileSync(args.json, JSON.stringify({ variant: VARIANT, ...result }, null, 1));
  process.exit(failing.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
