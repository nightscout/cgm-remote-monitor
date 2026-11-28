'use strict';

// How `repair` calls the loader (brief, shared contract 3): as a standalone
// command that prints one receipt, with the arguments the controller uses
// (LM-K, lib/legacy-move/tools.js):
//
//   <command> --tenant <uuid> --source <legacy site URL> [--window <from>/<to>] --out <dir>
//
// a re-export of the tenant, or of one window of it, from the source. The loader is lane LM-L's; this
// module only runs it. The source credential goes in the environment, never
// on the command line: NS_LOAD_SOURCE_CREDENTIAL and _KIND (kinds as
// ./site.js); the name is proposed here until the loader fixes its own.
//
// The command is NS_LOADER_COMMAND (a JSON array of program and arguments) or
// `nightscout load` from this installation.
const path = require('node:path');
const { execFile } = require('node:child_process');

const failure = code => Object.assign(new Error(code), { code });

function command (env = process.env) {
  if (env.NS_LOADER_COMMAND === undefined) return [process.execPath, path.resolve(__dirname, '../../../bin/nightscout.js'), 'load'];
  let parsed;
  try { parsed = JSON.parse(env.NS_LOADER_COMMAND); } catch { throw failure('COMPARE_LOADER_COMMAND'); }
  if (!Array.isArray(parsed) || !parsed.length || parsed.some(item => typeof item !== 'string' || !item)) throw failure('COMPARE_LOADER_COMMAND');
  return parsed;
}

// The last line of stdout that parses as a receipt object.
function receiptOf (stdout) {
  const lines = String(stdout).split('\n').map(line => line.trim()).filter(Boolean).reverse();
  for (const line of lines) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && typeof value.ok === 'boolean') return value;
    } catch { /* not the receipt line */ }
  }
  try {
    const value = JSON.parse(stdout);
    if (value && typeof value === 'object' && typeof value.ok === 'boolean') return value;
  } catch { /* no receipt */ }
  throw failure('COMPARE_LOADER_NO_RECEIPT');
}

function create ({ env = process.env, timeoutMs = 3600000 } = {}) {
  const [program, ...prefix] = command(env);
  return function runLoader ({ tenant, source, window, out }) {
    const args = [...prefix, '--tenant', tenant, '--source', source.url, ...(window ? ['--window', window] : []), ...(out ? ['--out', out] : [])];
    // Forward the target binding and optional legacy collection mapping to the loader.
    const target = Object.fromEntries(['NS_LOAD_TARGET_PG', 'NS_LOAD_TARGET_NAMESPACES', 'NS_LOAD_EVALUATOR', 'NS_LOAD_SOURCE_COLLECTIONS'].filter(name => env[name] !== undefined).map(name => [name, env[name]]));
    const childEnv = { PATH: env.PATH, HOME: env.HOME, TZ: 'UTC', ...target,
      NS_LOAD_SOURCE_CREDENTIAL: source.credential, NS_LOAD_SOURCE_CREDENTIAL_KIND: source.kind || 'api-secret' };
    return new Promise((resolve, reject) => {
      execFile(program, args, { env: childEnv, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
        let parsed;
        try { parsed = receiptOf(stdout); } catch (missing) { return reject(error ? failure('COMPARE_LOADER_FAILED') : missing); }
        // A non-zero exit is never a success, whatever the receipt says.
        resolve(error ? { ...parsed, ok: false } : parsed);
      });
    });
  };
}

module.exports = { create, command, receiptOf };
