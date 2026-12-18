'use strict';

// The loader and the comparator are standalone commands (shared contract 3 of
// the legacy move lanes). The controller runs each with explicit arguments and
// stores the receipt it prints; the tools read no migration record.
//
//   loader      <command> --tenant <uuid> --source <reference> [--window <from>/<to>] --out <dir>
//   comparator  <command> --tenant <uuid> --legacy <origin> --multitenant <origin>
//                         --host <public hostname> --window <from>/<to> --out <dir>
//   catch-up    <command> --tenant <uuid> --multitenant <origin> --host <public hostname>
//                         --legacy <origin> --credential-file <path>
//               (default `nightscout legacy-catchup`)
//
// No shell: the command is an argv array from the deployment's settings. The
// receipt is the last non-empty line of stdout. A run that prints no valid
// receipt, times out or cannot start is reported as a failed receipt naming
// the cause; its output is not quoted (it may hold source data).
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { receipt, valid } = require('./receipt');
const { readRefusals } = require('../tenant-archive/format');

const MAX_STDOUT = 1048576;

function failed (verb, tenant, detail, now) {
  return receipt({ verb, tenant, ok: false, checked: [{ name: 'invocation', ok: false, detail }], next: verb, at: now() });
}

function run (command, verb, tenant, flags, { timeoutMs, now = Date.now, env = process.env } = {}) {
  if (!Array.isArray(command) || !command.length || command.some(part => typeof part !== 'string' || !part)) {
    return Promise.resolve(failed(verb, tenant, 'MIGRATION_TOOL_UNCONFIGURED', now));
  }
  const args = [...command.slice(1)];
  for (const [name, value] of Object.entries(flags)) args.push('--' + name, String(value));
  return new Promise(resolve => {
    let out = '', size = 0, settled = false;
    const done = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    let child;
    try { child = spawn(command[0], args, { stdio: ['ignore', 'pipe', 'ignore'], env, shell: false }); } catch { return done(failed(verb, tenant, 'MIGRATION_TOOL_START_FAILED', now)); }
    const timer = setTimeout(() => { child.kill('SIGKILL'); done(failed(verb, tenant, 'MIGRATION_TOOL_TIMEOUT', now)); }, timeoutMs);
    child.on('error', () => done(failed(verb, tenant, 'MIGRATION_TOOL_START_FAILED', now)));
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_STDOUT) { child.kill('SIGKILL'); return done(failed(verb, tenant, 'MIGRATION_TOOL_OUTPUT_TOO_LARGE', now)); }
      out += chunk.toString('utf8');
    });
    child.on('close', code => {
      const line = out.split('\n').map(text => text.trim()).filter(Boolean).pop();
      let value; try { value = JSON.parse(line); } catch { value = null; }
      if (!valid(value) || value.tenant !== tenant) return done(failed(verb, tenant, 'MIGRATION_TOOL_NO_RECEIPT exit ' + code, now));
      // A non-zero exit is never a success, whatever the receipt says.
      done(code === 0 ? value : { ...value, ok: false });
    });
  });
}

function outputDir (root, tenant, verb, at) {
  const dir = path.join(root, tenant, verb + '-' + new Date(at).toISOString().replace(/[:.]/g, ''));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// The tools read their credentials from the environment, never from flags
// (coordinator ruling, 2026-11-27): the loader NS_LOAD_SOURCE_CREDENTIAL(_KIND),
// the comparator NS_COMPARE_{LEGACY,MULTITENANT}_CREDENTIAL(_KIND). A legacy move
// carries the root secret unchanged (legacy-move-credentials), so the tenant's
// root-secret file in credentialsDir reads both sides. Without the file the
// environment is passed as it is.
function credentialEnv (credentialsDir, tenant, base = process.env) {
  let secret = '';
  if (credentialsDir && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(tenant || '')) {
    try { secret = fs.readFileSync(path.join(credentialsDir, tenant), 'utf8').trim(); } catch { secret = ''; }
  }
  if (!secret) return { ...base };
  return { ...base, NS_LOAD_SOURCE_CREDENTIAL: secret, NS_LOAD_SOURCE_CREDENTIAL_KIND: 'api-secret',
    NS_COMPARE_LEGACY_CREDENTIAL: secret, NS_COMPARE_LEGACY_CREDENTIAL_KIND: 'api-secret',
    NS_COMPARE_MULTITENANT_CREDENTIAL: secret, NS_COMPARE_MULTITENANT_CREDENTIAL_KIND: 'api-secret' };
}

// tools({ loader, comparator, outputDir, timeoutMs }) -> the controller's tool port.
const CATCHUP = Object.freeze([process.execPath, require('node:path').join(__dirname, '..', '..', 'bin', 'nightscout.js'), 'legacy-catchup']);

// loadEnv(env) -> the loader's environment (lib/legacy-move/index.js loaderOf: the
// default loader's target); the other tools run with the environment as it is.
function create ({ loader, loadEnv = base => base, comparator, catchup = CATCHUP, credentialsDir, outputDir: root, timeoutMs = 3600000, now = Date.now, env }) {
  return Object.freeze({
    async load ({ tenant, source, window }) {
      const out = outputDir(root, tenant, 'load', now());
      const result = await run(loader, 'load', tenant, { tenant, source, ...(window ? { window } : {}), out },
        { timeoutMs, now, env: credentialEnv(credentialsDir, tenant, loadEnv(env || process.env)) });
      const transform = result.checked.find(row => row.name === 'transform');
      const detail = transform?.detail;
      // Older tool receipts carry only a bounded sample. The new loader binds
      // the complete list by checksum; import it through the owned directory
      // rather than expanding the subprocess stdout protocol.
      if (!detail?.refusalsSha256 || !detail.refused) return result;
      try {
        const refusals = await readRefusals(path.join(out, 'archive'), { count: detail.refused, sha256: detail.refusalsSha256 });
        return { ...result, checked: result.checked.map(row => row === transform
          ? { ...transform, detail: { ...detail, refusals } } : row) };
      } catch (error) {
        return { ...result, ok: false, checked: [...result.checked,
          { name: 'refusal report', ok: false, detail: { code: error.code || 'LOAD_REFUSALS_UNAVAILABLE' } }] };
      }
    },
    compare: ({ tenant, legacy, multitenant, host, window }) => run(comparator, 'compare', tenant,
      { tenant, legacy, multitenant, host, window, out: outputDir(root, tenant, 'compare', now()) }, { timeoutMs, now, env: credentialEnv(credentialsDir, tenant, env || process.env) }),
    catchup: ({ tenant, multitenant, host, legacy }) => run(catchup, 'catchup', tenant,
      { tenant, multitenant, host, legacy, 'credential-file': path.join(credentialsDir || '/nonexistent', tenant) }, { timeoutMs, now, env })
  });
}

module.exports = { create, run, credentialEnv, CATCHUP };
