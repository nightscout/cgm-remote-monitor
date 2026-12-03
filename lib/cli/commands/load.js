'use strict';

// `nightscout load`: the legacy-move loader (queue item BFQ-CAP02) as a
// standalone command (legacy move lanes brief, shared contract 3), with the
// flags the migration controller and the comparator's repair pass:
//
//   nightscout load --tenant <uuid> --source <url> --out <dir> [--window <from>/<to>]
//   nightscout load --tenant <uuid> --archive <dir> --out <dir>      (import an existing archive)
//   nightscout load --tenant <uuid> --source <url> --out <dir> --export-only
//
// The source is a mongodb:// URL (database in the path, no user) or a legacy
// site's https:// origin. It is exported to <out>/archive (lib/tenant-archive)
// and imported into the multitenant database: without --window the whole
// tenant (initial import: an empty target, or the same archive again); with
// --window the target's records in [from, to) are replaced by the source's,
// so a record deleted on the source is removed.
//
// Environment, never flags:
//   NS_LOAD_SOURCE_CREDENTIAL, NS_LOAD_SOURCE_CREDENTIAL_KIND
//     mongodb-tenant | mongodb-cluster-reader (user:password), or
//     api-secret | api-secret-sha1 | token (REST)
//   NS_LOAD_SOURCE_COLLECTIONS  JSON mapping from logical to MongoDB collection names (optional)
//   NS_LOAD_TARGET_PG          the restore-mode identity's connection string
//   NS_LOAD_TARGET_NAMESPACES  JSON: entries, treatments, devicestatus, profile,
//                              food, activity, storageKeys, clock
//   NS_LOAD_EVALUATOR          JSON {namespace, consumer}: mark the evaluator pending (optional)
//
// Prints one receipt (JSON, one line). Exit 0 loaded; 1 not loaded; 64 usage.
const fs = require('node:fs');
const path = require('node:path');
const { receipt: makeReceipt } = require('../../legacy-move/receipt');
const archiveFormat = require('../../tenant-archive/format');

const EX_FAILED = 1, EX_USAGE = 64;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const usageError = message => Object.assign(new Error(message), { usage: true });

function parseArgs (args) {
  const out = {};
  const value = (i, name) => { if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw usageError(name + ' needs a value'); return args[i + 1]; };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case '--tenant': out.tenant = value(i, arg); i++; break;
      case '--source': out.source = value(i, arg); i++; break;
      case '--archive': out.archive = value(i, arg); i++; break;
      case '--out': out.out = value(i, arg); i++; break;
      case '--window': out.window = value(i, arg); i++; break;
      case '--export-only': out.exportOnly = true; break;
      default: throw usageError('unknown argument ' + JSON.stringify(arg));
    }
  }
  if (!UUID.test(out.tenant || '')) throw usageError('--tenant <uuid> is required');
  if (!out.out) throw usageError('--out is required');
  if (!!out.source === !!out.archive) throw usageError('exactly one of --source or --archive');
  if (out.archive && (out.window || out.exportOnly)) throw usageError('--archive takes neither --window nor --export-only');
  if (out.window !== undefined) {
    const parts = out.window.split('/');
    const [from, to] = parts.map(Date.parse);
    if (parts.length !== 2 || !Number.isFinite(from) || !Number.isFinite(to) || !(from < to)) throw usageError('--window <from>/<to>');
    out.window = { from, to };
  }
  return out;
}

function targetConfig (env) {
  const connectionString = env.NS_LOAD_TARGET_PG;
  let namespaces, evaluator = null;
  try { namespaces = JSON.parse(env.NS_LOAD_TARGET_NAMESPACES || 'null'); } catch { namespaces = null; }
  if (!connectionString || !namespaces) throw Object.assign(new Error('LOAD_TARGET_UNCONFIGURED'), { code: 'LOAD_TARGET_UNCONFIGURED' });
  if (env.NS_LOAD_EVALUATOR) {
    try { evaluator = JSON.parse(env.NS_LOAD_EVALUATOR); } catch { throw Object.assign(new Error('LOAD_EVALUATOR'), { code: 'LOAD_EVALUATOR' }); }
  }
  return { connectionString, namespaces, evaluator };
}

// load(flags, env) -> receipt. Exported for tests and the controller's in-process use.
async function load (flags, env = process.env, { controls = {} } = {}) {
  const checked = [];
  const done = (ok, next) => makeReceipt({ verb: 'load', tenant: flags.tenant, ok, checked, next, at: Date.now() });
  fs.mkdirSync(flags.out, { recursive: true, mode: 0o700 });
  let dir = flags.archive;
  if (flags.source) {
    dir = path.join(flags.out, 'archive');
    let source;
    try {
      source = require('../../tenant-archive/sources').open(flags.source, env, controls);
    } catch (error) {
      checked.push({ name: 'source', ok: false, detail: { code: error.code || 'LOAD_SOURCE' } });
      return done(false, 'fix-arguments');
    }
    try {
      const began = performance.now();
      const { manifest, timings } = await require('../../tenant-archive/export').writeArchive({ tenant: flags.tenant, source, out: dir,
        window: flags.window || null, describe: source.describe, ...(controls.transform ? { transform: controls.transform } : {}) });
      const seconds = (performance.now() - began) / 1000;
      const documents = Object.values(manifest.domains).reduce((sum, d) => sum + d.rows, 0);
      checked.push({ name: 'export', ok: true, detail: { adapter: source.describe.adapter, kind: source.describe.kind, seconds, documents,
        docsPerSecond: seconds > 0 ? Math.round(documents / seconds) : null,
        bytes: Object.values(manifest.domains).reduce((sum, d) => sum + d.bytes, 0),
        rows: Object.fromEntries(Object.entries(manifest.domains).map(([k, d]) => [k, d.rows])), perDomain: timings } });
    } catch (error) {
      checked.push({ name: 'export', ok: false, detail: { code: error.code || error.name } });
      return done(false, 'load');
    } finally {
      await source.close().catch(() => {});
    }
  }
  let verified;
  try {
    verified = await archiveFormat.verify(dir, { tenant: flags.tenant });
    const { manifest, refusalsSha256, contentSha256 } = verified;
    const refused = manifest.refused.count;
    const first = await archiveFormat.readRefusals(dir, { count: refused, sha256: refusalsSha256, limit: 50 });
    const perDomain = Object.fromEntries(archiveFormat.DOMAINS.map(domain => {
      const { scanned, outside, read, rows, refused, idTypes } = manifest.domains[domain];
      return [domain, { scanned: scanned ?? null, outside: outside ?? null, read, admitted: rows, refused, ...(idTypes ? { idTypes } : {}) }];
    }));
    checked.push({ name: 'transform', ok: refused === 0, detail: { refused, first, refusalsSha256, contentSha256,
      coverage: manifest.source?.coverage || 'unknown', window: manifest.window, perDomain } });
  } catch (error) {
    checked.push({ name: flags.exportOnly ? 'export' : 'import', ok: false,
      detail: { code: error.code || error.name, ...(error.detail === undefined ? {} : { detail: error.detail }) } });
    return done(false, 'load');
  }
  if (flags.exportOnly) return done(checked.every(c => c.ok), null);
  let target;
  try { target = targetConfig(env); } catch (error) {
    checked.push({ name: 'target', ok: false, detail: { code: error.code } });
    return done(false, 'fix-arguments');
  }
  const { Client } = require('pg');
  const client = new Client({ connectionString: target.connectionString, application_name: 'nightscout-load' });
  try {
    await client.connect();
    const began = performance.now();
    const result = await require('../../tenant-archive/import').importArchive(client, dir, { tenant: flags.tenant,
      mode: verified.manifest.window ? 'window' : 'initial', verified,
      namespaces: target.namespaces, consumer: target.evaluator, controls });
    const seconds = (performance.now() - began) / 1000;
    const documents = Object.values(result.rows).reduce((a, b) => a + b, 0);
    checked.push({ name: 'import', ok: true, detail: { ...result, seconds, docsPerSecond: seconds > 0 ? Math.round(documents / seconds) : null } });
  } catch (error) {
    checked.push({ name: 'import', ok: false, detail: { code: error.code || error.name, ...(error.detail === undefined ? {} : { detail: error.detail }) } });
    return done(false, 'load');
  } finally {
    await client.end().catch(() => {});
  }
  const ok = checked.every(c => c.ok);
  return done(ok, ok ? 'follow' : 'inspect');
}

async function run (args, io) {
  let flags;
  try { flags = parseArgs(args); } catch (error) {
    io.stderr.write('nightscout load: ' + error.message + '\n');
    const at = args.indexOf('--tenant');
    io.stdout.write(JSON.stringify(makeReceipt({ verb: 'load', tenant: at >= 0 && args[at + 1] || null, ok: false,
      checked: [{ name: 'arguments', ok: false, detail: { code: 'LOAD_USAGE' } }], next: 'fix-arguments', at: Date.now() })) + '\n');
    return EX_USAGE;
  }
  const result = await load(flags, io.env || process.env);
  try { fs.writeFileSync(path.join(flags.out, 'load-receipt.json'), JSON.stringify(result, null, 1) + '\n', { mode: 0o600 }); } catch { /* the stdout receipt stands */ }
  io.stdout.write(JSON.stringify(result) + '\n');
  if (result.ok) return 0;
  return result.checked.some(c => c.name === 'arguments' || c.name === 'target' || c.name === 'source') ? EX_USAGE : EX_FAILED;
}

module.exports = { run, parseArgs, load };
