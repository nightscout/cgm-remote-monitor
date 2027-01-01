'use strict';

// `nightscout compare`: the legacy-move comparator (lib/legacy-move/comparator)
// as a standalone command (legacy-move lanes brief, shared contract 3), with
// the flags the migration controller passes (LM-K, lib/legacy-move/tools.js):
//
//   nightscout compare [--repair] --tenant <uuid> --legacy <site URL>
//                      --multitenant <api URL> [--host <public hostname>]
//                      --window <from>/<to> [--out <absolute dir>]
//                      [--collections <name,...>] [--page-size N]
//
// Read-only without --repair. The legacy site is side A, the source; the
// multitenant api is side B, reached at --multitenant with --host as the Host
// header. The same comparison serves the rollback check ("legacy is current").
// Collections: entries, treatments, devicestatus, activity, profile, food,
// settings, evaluator (default all). --repair re-exports the tenant from the
// legacy site through the loader's command (NS_LOADER_COMMAND, see
// lib/legacy-move/comparator/loader.js) and compares again.
//
// Credentials come from the environment, never the command line:
//   NS_COMPARE_LEGACY_CREDENTIAL, NS_COMPARE_MULTITENANT_CREDENTIAL, or
//   NS_COMPARE_CREDENTIAL for both; each with _KIND (api-secret |
//   api-secret-sha1 | token; default api-secret).
//
// Prints one receipt (JSON, one line). Exit 0 clean; 1 differing; 64 usage;
// 69 a site could not be read.
const comparator = require('../../legacy-move/comparator');

const EX_DIFFERING = 1, EX_USAGE = 64, EX_UNAVAILABLE = 69;
const usageError = message => Object.assign(new Error(message), { usage: true });

function parseArgs (args) {
  const out = {};
  const value = (i, name) => { if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw usageError(name + ' needs a value'); return args[i + 1]; };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case '--repair': out.repair = true; break;
      case '--tenant': out.tenant = value(i, arg); i++; break;
      case '--legacy': out.legacy = value(i, arg); i++; break;
      case '--multitenant': out.multitenant = value(i, arg); i++; break;
      case '--host': out.host = value(i, arg); i++; break;
      case '--window': out.window = value(i, arg); i++; break;
      case '--out': out.out = value(i, arg); i++; break;
      case '--collections': out.collections = value(i, arg).split(',').map(name => name.trim()).filter(Boolean); i++; break;
      case '--page-size': out.pageSize = Number(value(i, arg)); i++; break;
      default: throw usageError('unknown argument ' + JSON.stringify(arg));
    }
  }
  for (const flag of ['tenant', 'legacy', 'multitenant', 'window']) {
    if (out[flag] === undefined) throw usageError('--' + flag + ' is required');
  }
  return out;
}

async function run (args, io) {
  let flags;
  try { flags = parseArgs(args); } catch (error) {
    // The caller always gets a receipt on stdout (shared contract 1).
    io.stderr.write('nightscout compare: ' + error.message + '\n');
    const at = args.indexOf('--tenant');
    io.stdout.write(JSON.stringify({ verb: args.includes('--repair') ? 'repair' : 'compare', tenant: at >= 0 && args[at + 1] || null,
      ok: false, before: null, after: null, checked: [{ name: 'arguments', ok: false, detail: { code: 'COMPARE_USAGE' } }],
      next: 'fix-arguments', at: new Date().toISOString() }) + '\n');
    return EX_USAGE;
  }
  const env = io.env || process.env;
  const request = comparator.fromFlags(flags, env);
  let receipt;
  if (flags.repair) {
    let loader;
    try { loader = require('../../legacy-move/comparator/loader').create({ env }); } catch (error) {
      io.stderr.write('nightscout compare: ' + error.code + '\n');
      return EX_USAGE;
    }
    receipt = await comparator.repair({ ...request, loader });
  } else receipt = await comparator.compare(request);
  io.stdout.write(JSON.stringify(receipt) + '\n');
  if (receipt.ok) return 0;
  if (receipt.checked.some(check => check.name === 'arguments')) return EX_USAGE;
  if (receipt.next === 'retry') return EX_UNAVAILABLE;
  return EX_DIFFERING;
}

module.exports = { run, parseArgs };
