'use strict';

// Once-per-deployment verification (contracts C6(1)). The deployment's
// provision step runs it after the catalogues are migrated and granted; no
// serving role runs it, at boot, on a probe or during recovery. Two properties:
//
//   forced    every table a catalogue leaves under FORCE ROW LEVEL SECURITY
//             (replayed from the catalogue's own statements, not kept by hand)
//             has row-level security enabled and forced.
//   definer   no function that a login without SUPERUSER or BYPASSRLS can
//             execute runs as SECURITY DEFINER under an owner that can bypass
//             row-level security. This is the one check over objects the
//             catalogues do not own (extensions, operator monitoring objects);
//             everything else they add is ignored.
//
// verify(client, { catalogues: [{ namespace, catalogue }], storageKeysNamespace })
// resolves, or rejects with DEPLOYMENT_VERIFICATION_FAILED and the offending
// table names and function signatures (no login names, no values).
const { validateCatalogue, renderMigration } = require('./catalogue');

const IDENT = String.raw`(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const NAME = IDENT + String.raw`(?:\s*\.\s*` + IDENT + ')?';
const STATEMENTS = new RegExp([
  String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(` + NAME + String.raw`)\s+(NO\s+FORCE|FORCE|DISABLE)\s+ROW\s+LEVEL\s+SECURITY`,
  String.raw`\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(` + NAME + ')',
  String.raw`\bALTER\s+TABLE\s+(` + NAME + String.raw`)\s+RENAME\s+TO\s+(` + IDENT + ')'
].join('|'), 'gi');
const unquote = part => part.startsWith('"') ? part.slice(1, -1) : part.toLowerCase();
function qualify (name, namespace) {
  const parts = name.match(new RegExp(IDENT, 'g')).map(unquote);
  return parts.length === 2 ? parts[0] + '.' + parts[1] : namespace + '.' + parts[0];
}

// The qualified tables a catalogue leaves with FORCE ROW LEVEL SECURITY.
function forcedTables (namespace, catalogue, storageKeysNamespace) {
  const forced = new Set();
  for (const migration of validateCatalogue(catalogue)) {
    for (const sql of renderMigration(migration, namespace, storageKeysNamespace)) {
      for (const m of sql.matchAll(STATEMENTS)) {
        if (m[1]) {
          const table = qualify(m[1], namespace);
          if (/^FORCE$/i.test(m[2])) forced.add(table); else forced.delete(table);
        } else if (m[3]) {
          forced.delete(qualify(m[3], namespace));
        } else if (forced.delete(qualify(m[4], namespace))) {
          const before = qualify(m[4], namespace);
          forced.add(before.slice(0, before.lastIndexOf('.') + 1) + unquote(m[5]));
        }
      }
    }
  }
  return [...forced].sort();
}

// A table that does not exist holds no tenant data; the ledger check reports it.
const UNFORCED = `SELECT coalesce(array_agg(t.ns || '.' || t.rel ORDER BY 1), '{}') AS tables
  FROM unnest($1::text[], $2::text[]) AS t(ns, rel)
  JOIN pg_namespace s ON s.nspname = t.ns JOIN pg_class c ON c.relnamespace = s.oid AND c.relname = t.rel
  WHERE NOT (c.relrowsecurity AND c.relforcerowsecurity)`;
const DEFINERS = `SELECT coalesce(array_agg(DISTINCT p.oid::regprocedure::text), '{}') AS functions
  FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
  WHERE p.prosecdef AND (o.rolsuper OR o.rolbypassrls)
    AND EXISTS (SELECT 1 FROM pg_roles l WHERE l.rolcanlogin AND NOT l.rolsuper AND NOT l.rolbypassrls
      AND has_function_privilege(l.oid, p.oid, 'EXECUTE'))`;

async function verify (client, { catalogues, storageKeysNamespace } = {}) {
  if (!Array.isArray(catalogues)) throw new TypeError('Explicit catalogues required');
  const tables = [...new Set(catalogues.flatMap(({ namespace, catalogue }) => forcedTables(namespace, catalogue, storageKeysNamespace)))];
  const split = tables.map(name => [name.slice(0, name.indexOf('.')), name.slice(name.indexOf('.') + 1)]);
  const unforced = (await client.query(UNFORCED, [split.map(x => x[0]), split.map(x => x[1])])).rows[0].tables;
  const definers = (await client.query(DEFINERS)).rows[0].functions;
  if (unforced.length || definers.length) {
    throw Object.assign(new Error('DEPLOYMENT_VERIFICATION_FAILED: unforced ' + JSON.stringify(unforced) + ', definers ' + JSON.stringify(definers)),
      { code: 'DEPLOYMENT_VERIFICATION_FAILED', unforced, definers });
  }
  return Object.freeze({ forced: tables.length });
}

module.exports = { forcedTables, verify };
