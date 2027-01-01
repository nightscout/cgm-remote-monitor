'use strict';

// `nightscout admin provision`: a thin client of the admin role's tenant
// provisioning REST resource (lib/tenant-registry/rest.js; decisions
// provisioning-split and operator-rest-api). It holds no database or Vault
// credential; it reaches the admin listener as any operator client does.
//
//   nightscout admin provision --id <uuid> --host <host> [--host <host>...]
//                              [--internal-host <host>] [--ref <label>]
//   nightscout admin provision --seed <file.json|file.csv> [--batch N]
//   common: [--url http://<private address>:<port> | --socket <path>]
//           [--secrets-out <file>] [--timeout MS]
//
// The listener defaults to http://ADMIN_HOSTNAME:ADMIN_PORT. Seeds go out in
// batches of at most 100 (the API bound). One line per tenant on stdout:
//   <ref|-> <id> <created|existing|refused> [code]
// With --secrets-out, each 'created' tenant's root secret is requested and
// appended to that file (mode 0600, JSON lines {ref,id,rootSecret}); it is never
// written to stdout, stderr or a log. Re-running is safe: provisioned tenants
// answer 'existing' and no secret is issued again.
//
// Seed schema (one for both formats):
//   id            canonical lower-case UUID (required)
//   hosts         public aliases; JSON array, CSV `hosts` column separated by ';'
//   internalHost  canonical internal name (CSV column `internal_host`)
//   ref           optional label ^[A-Za-z0-9_.-]{1,64}$, echoed in results
// JSON: { "version": 1, "tenants": [ { ... }, ... ] }
// CSV:  a header row naming `id`, `hosts` and optionally `internal_host`, `ref`;
//       no quoting; one tenant per line.
//
// Exit: 0 every tenant created or existing; 1 any refused; 64 usage or seed
// invalid; 69 the admin listener unavailable or answered unexpectedly.
//
//   nightscout admin remove --id <uuid> [--url URL | --socket PATH] [--timeout MS]
//
// Removal from the registry after the tenant's deletion has executed
// (DELETE /v1/tenants/{id}). One line: <id> <removed|existing|refused> [code].
// Exit 0 removed or already removed; 1 refused (for example
// TENANT_REMOVAL_REQUIRES_DELETION); 64 usage; 69 unavailable.
//
//   nightscout admin inspect --id <uuid> [--json] [--url URL | --socket PATH] [--timeout MS]
//
// What the registry, the provisioning records and Vault hold for one id
// (GET /v1/tenants/{id}/provisioning; presence only, never a value). One line:
//   <id> <absent|residue|complete|incomplete|removed|unverified> <action> [finding...]
// action: provision (run `admin provision` for the id; safe, adopts the keys of
// an interrupted run), none, inspect-again (Vault could not be read) or
// operator (provisioning refuses this id and repairs nothing). --json prints
// the whole inspection. Exit 0 complete; 1 any other state; 64 usage; 69 unavailable.
//
//   nightscout admin rotate-signing --id <uuid> [--url URL | --socket PATH] [--timeout MS]
//
// Rotate one tenant's signing version (POST /v1/tenants/{id}/signing-version;
// decision deployment-signing-secret). Tokens and sessions issued under the
// old version stop verifying at once; new ones use the new version. Each run
// is one rotation. One line: <id> rotated <version> | <id> refused <code>.
// Exit 0 rotated; 1 refused (TENANT_NOT_FOUND,
// TENANT_SIGNING_ROTATION_REQUIRES_ACTIVE, TENANT_PROVISION_BUSY); 64 usage; 69 unavailable.
//
//   nightscout admin activity --id <uuid> [--url URL | --socket PATH] [--timeout MS]
//   nightscout admin <suspend|unsuspend|pause|unpause> --id <uuid> [--expected-version N]
//                                       [--url URL | --socket PATH] [--timeout MS]
//
// Read or change one tenant's activity (GET /v1/tenants/{id}/activity, POST
// /v1/tenants/{id}/activity/{verb}; decisions activity-is-pause-suspend and
// owner-may-pause: only the operator suspends). Suspended: nothing runs and every
// request is refused. Paused: uploads are stored, alarms are not computed or
// delivered, the site cannot be viewed. With --expected-version a change is refused
// if the activity moved since that version. One line: <id> <active|paused|suspended>
// <version> | <id> refused <code>. Exit 0 read or applied; 1 refused (TENANT_NOT_FOUND,
// ACTIVITY_VERSION_CONFLICT, ACTIVITY_TENANT_DELETED, ACTIVITY_VERB_INVALID); 64 usage; 69 unavailable.
const fs = require('node:fs');
const path = require('node:path');

const { endpoint, call } = require('./admin-transport');

const EX_USAGE = 64, EX_UNAVAILABLE = 69;
const MAX_BATCH = 100, MAX_SEED = 100000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const usageError = message => Object.assign(new Error(message), { usage: true });

function parseArgs (args) {
  const out = { hosts: [] };
  const value = (i, name) => { if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw usageError(name + ' needs a value'); return args[i + 1]; };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case '--id': out.id = value(i, arg); i++; break;
      case '--host': out.hosts.push(value(i, arg)); i++; break;
      case '--internal-host': out.internalHost = value(i, arg); i++; break;
      case '--ref': out.ref = value(i, arg); i++; break;
      case '--seed': out.seed = value(i, arg); i++; break;
      case '--batch': out.batch = Number(value(i, arg)); i++; break;
      case '--url': out.url = value(i, arg); i++; break;
      case '--socket': out.socket = value(i, arg); i++; break;
      case '--secrets-out': out.secretsOut = value(i, arg); i++; break;
      case '--timeout': out.timeout = Number(value(i, arg)); i++; break;
      case '--json': out.json = true; break;
      case '--expected-version': out.expectedVersion = Number(value(i, arg)); i++; break;
      default: throw usageError('unknown argument ' + JSON.stringify(arg));
    }
  }
  if (!!out.seed === !!out.id) throw usageError('give either --seed or --id');
  if (out.seed && (out.hosts.length || out.internalHost || out.ref)) throw usageError('--host, --internal-host and --ref apply to --id only');
  if (out.batch !== undefined && (!Number.isSafeInteger(out.batch) || out.batch < 1 || out.batch > MAX_BATCH)) throw usageError('--batch must be 1..' + MAX_BATCH);
  if (out.timeout !== undefined && (!Number.isSafeInteger(out.timeout) || out.timeout < 1 || out.timeout > 600000)) throw usageError('--timeout must be 1..600000 ms');
  if (out.expectedVersion !== undefined && (!Number.isSafeInteger(out.expectedVersion) || out.expectedVersion < 1)) throw usageError('--expected-version must be a positive integer');
  if (out.url && out.socket) throw usageError('give --url or --socket, not both');
  if (out.socket && !path.isAbsolute(out.socket)) throw usageError('--socket must be an absolute path');
  if (out.secretsOut && !path.isAbsolute(out.secretsOut)) throw usageError('--secrets-out must be an absolute path');
  return out;
}

function seedRows (file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { throw usageError('cannot read seed file'); }
  let rows;
  if (/\.json$/i.test(file)) {
    let doc; try { doc = JSON.parse(text); } catch { throw usageError('seed JSON is not valid'); }
    if (!doc || doc.version !== 1 || !Array.isArray(doc.tenants) || Object.keys(doc).some(key => !['version', 'tenants'].includes(key))) throw usageError('seed JSON must be { "version": 1, "tenants": [...] }');
    rows = doc.tenants;
  } else if (/\.csv$/i.test(file)) {
    const lines = text.split(/\r?\n/).filter(line => line.trim());
    if (!lines.length || /["']/.test(text)) throw usageError('seed CSV needs a header row and no quoting');
    const header = lines[0].split(',').map(cell => cell.trim());
    const allowed = ['id', 'hosts', 'internal_host', 'ref'];
    if (!header.includes('id') || header.some(cell => !allowed.includes(cell)) || new Set(header).size !== header.length) throw usageError('seed CSV header must name id and only hosts, internal_host, ref');
    rows = lines.slice(1).map(line => {
      const cells = line.split(',').map(cell => cell.trim());
      if (cells.length !== header.length) throw usageError('seed CSV row has the wrong number of cells');
      const cell = Object.fromEntries(header.map((name, i) => [name, cells[i]]));
      return { id: cell.id, ...(cell.hosts ? { hosts: cell.hosts.split(';').map(host => host.trim()).filter(Boolean) } : {}),
        ...(cell.internal_host ? { internalHost: cell.internal_host } : {}), ...(cell.ref ? { ref: cell.ref } : {}) };
    });
  } else throw usageError('seed file must end in .json or .csv');
  if (!rows.length || rows.length > MAX_SEED) throw usageError('seed must list 1..' + MAX_SEED + ' tenants');
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some(key => !['id', 'hosts', 'internalHost', 'ref'].includes(key))) {
      throw usageError('seed tenant fields are id, hosts, internalHost, ref');
    }
  }
  return rows;
}

// Shared configuration-only part of provision; no HTTP or secret sink is opened.
function provisionRows (options) {
  return options.seed ? seedRows(options.seed)
    : [{ id: options.id, ...(options.hosts.length ? { hosts: options.hosts } : {}), ...(options.internalHost ? { internalHost: options.internalHost } : {}),
      ...(options.ref ? { ref: options.ref } : {}) }];
}

function secretsSink (file) {
  if (!file) return null;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0), 0o600);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw new Error();
  } catch {
    if (fd !== undefined) fs.closeSync(fd);
    throw usageError('--secrets-out must be a regular file of this user with mode 0600');
  }
  return { write (row) { fs.writeSync(fd, JSON.stringify(row) + '\n'); }, close () { fs.closeSync(fd); } };
}

async function provision (args, io) {
  const options = parseArgs(args);
  if (options.json) throw usageError('--json applies to inspect only');
  if (options.expectedVersion !== undefined) throw usageError('--expected-version applies to activity verbs only');
  const target = endpoint(options, io.env || process.env);
  const timeout = options.timeout || 120000;
  const issue = !!options.secretsOut;
  const rows = provisionRows(options);
  const sink = secretsSink(options.secretsOut);
  const size = options.batch || MAX_BATCH;
  let refused = 0;
  const report = result => {
    if (result.rootSecret !== undefined) {
      if (sink) sink.write({ ...(result.ref ? { ref: result.ref } : {}), id: result.id, rootSecret: result.rootSecret });
    }
    if (result.outcome === 'refused') refused++;
    io.stdout.write([result.ref || '-', result.id === null || result.id === undefined ? '-' : result.id, result.outcome, ...(result.code ? [result.code] : [])].join(' ') + '\n');
  };
  try {
    for (let start = 0; start < rows.length; start += size) {
      const batch = rows.slice(start, start + size).map(row => issue ? { ...row, issueRootSecret: true } : row);
      const answer = await call(target, 'POST', '/v1/tenants/batch', { tenants: batch }, timeout);
      if (answer.status === 200 && Array.isArray(answer.body?.results) && answer.body.results.length === batch.length) {
        answer.body.results.forEach(report);
        continue;
      }
      const code = typeof answer.body?.code === 'string' ? answer.body.code : 'HTTP_' + answer.status;
      if (answer.status === 422 || answer.status === 413) {
        // The whole batch was refused before any work (duplicates, bounds).
        for (const row of batch) report({ id: typeof row.id === 'string' ? row.id : null, ref: row.ref, outcome: 'refused', code });
        continue;
      }
      throw new Error('admin listener answered ' + answer.status + ' ' + code);
    }
  } finally { if (sink) sink.close(); }
  return refused ? 1 : 0;
}

async function remove (args, io) {
  const options = parseArgs(args);
  if (!options.id || options.hosts.length || options.internalHost || options.ref || options.batch || options.secretsOut || options.json || options.expectedVersion !== undefined) throw usageError('remove takes --id only (and --url, --socket, --timeout)');
  if (!UUID.test(options.id)) throw usageError('--id must be a canonical lower-case UUID');
  const target = endpoint(options, io.env || process.env);
  const answer = await call(target, 'DELETE', '/v1/tenants/' + options.id, undefined, options.timeout || 120000);
  if (answer.status === 200 && ['removed', 'existing'].includes(answer.body?.outcome)) {
    io.stdout.write(options.id + ' ' + answer.body.outcome + '\n');
    return 0;
  }
  const code = typeof answer.body?.code === 'string' && /^[A-Z_]{1,80}$/.test(answer.body.code) ? answer.body.code : 'HTTP_' + answer.status;
  if ([404, 409, 422].includes(answer.status)) { io.stdout.write(options.id + ' refused ' + code + '\n'); return 1; }
  throw new Error('admin listener answered ' + answer.status + ' ' + code);
}

async function rotateSigning (args, io) {
  const options = parseArgs(args);
  if (!options.id || options.hosts.length || options.internalHost || options.ref || options.batch || options.secretsOut || options.json || options.expectedVersion !== undefined) throw usageError('rotate-signing takes --id only (and --url, --socket, --timeout)');
  if (!UUID.test(options.id)) throw usageError('--id must be a canonical lower-case UUID');
  const target = endpoint(options, io.env || process.env);
  const answer = await call(target, 'POST', '/v1/tenants/' + options.id + '/signing-version', undefined, options.timeout || 120000);
  if (answer.status === 200 && answer.body?.id === options.id && answer.body.outcome === 'rotated' && Number.isSafeInteger(answer.body.signingVersion)) {
    io.stdout.write(options.id + ' rotated ' + answer.body.signingVersion + '\n');
    return 0;
  }
  const code = typeof answer.body?.code === 'string' && /^[A-Z_]{1,80}$/.test(answer.body.code) ? answer.body.code : 'HTTP_' + answer.status;
  if ([404, 409, 422].includes(answer.status)) { io.stdout.write(options.id + ' refused ' + code + '\n'); return 1; }
  throw new Error('admin listener answered ' + answer.status + ' ' + code);
}

async function inspect (args, io) {
  const options = parseArgs(args);
  if (!options.id || options.hosts.length || options.internalHost || options.ref || options.batch || options.secretsOut || options.expectedVersion !== undefined) throw usageError('inspect takes --id only (and --json, --url, --socket, --timeout)');
  if (!UUID.test(options.id)) throw usageError('--id must be a canonical lower-case UUID');
  const target = endpoint(options, io.env || process.env);
  const answer = await call(target, 'GET', '/v1/tenants/' + options.id + '/provisioning', undefined, options.timeout || 120000);
  const body = answer.body;
  // Only an answer of the published shape is reported; anything else is the listener being unavailable.
  if (answer.status !== 200 || body?.id !== options.id || !require('../../tenant-registry/inspection-shape')(body) ||
      body.findings.some(finding => typeof finding !== 'string' || !/^(record|vault):[A-Za-z0-9:_-]{1,160}$/.test(finding))) {
    const code = typeof body?.code === 'string' && /^[A-Z_]{1,80}$/.test(body.code) ? body.code : 'HTTP_' + answer.status;
    throw new Error('admin listener answered ' + answer.status + ' ' + code);
  }
  io.stdout.write(options.json ? JSON.stringify(body) + '\n' : [options.id, body.provisioning, body.action, ...body.findings].join(' ') + '\n');
  return body.provisioning === 'complete' ? 0 : 1;
}

const ACTIVITY_VERBS = ['suspend', 'unsuspend', 'pause', 'unpause'];
async function activity (verb, args, io) {
  const options = parseArgs(args);
  if (!options.id || options.hosts.length || options.internalHost || options.ref || options.batch || options.secretsOut || options.json ||
      (!verb && options.expectedVersion !== undefined)) {
    throw usageError((verb || 'activity') + ' takes --id only (and ' + (verb ? '--expected-version, ' : '') + '--url, --socket, --timeout)');
  }
  if (!UUID.test(options.id)) throw usageError('--id must be a canonical lower-case UUID');
  const target = endpoint(options, io.env || process.env);
  const path = '/v1/tenants/' + options.id + '/activity' + (verb ? '/' + verb : '');
  const answer = verb
    ? await call(target, 'POST', path, options.expectedVersion === undefined ? {} : { expectedVersion: options.expectedVersion }, options.timeout || 120000)
    : await call(target, 'GET', path, undefined, options.timeout || 120000);
  const body = answer.body;
  if (answer.status === 200 && body?.id === options.id && ['active', 'paused', 'suspended'].includes(body.state) && Number.isSafeInteger(body.version)) {
    io.stdout.write(options.id + ' ' + body.state + ' ' + body.version + '\n');
    return 0;
  }
  const code = typeof body?.code === 'string' && /^[A-Z_]{1,80}$/.test(body.code) ? body.code : 'HTTP_' + answer.status;
  if ([404, 409, 422].includes(answer.status)) { io.stdout.write(options.id + ' refused ' + code + '\n'); return 1; }
  throw new Error('admin listener answered ' + answer.status + ' ' + code);
}

async function run (args, io) {
  const [verb, ...rest] = args;
  try {
    if (verb === 'provision') return await provision(rest, io);
    if (verb === 'remove') return await remove(rest, io);
    if (verb === 'inspect') return await inspect(rest, io);
    if (verb === 'rotate-signing') return await rotateSigning(rest, io);
    if (verb === 'activity') return await activity(null, rest, io);
    if (ACTIVITY_VERBS.includes(verb)) return await activity(verb, rest, io);
    if (verb === 'migrate') return await require('./admin-migrate').run(rest, io);
    throw usageError('usage: nightscout admin provision (--id <uuid> --host <host>... | --seed <file>) [--url URL | --socket PATH] [--secrets-out FILE] [--batch N]' +
      ' | nightscout admin remove --id <uuid> [--url URL | --socket PATH]' +
      ' | nightscout admin inspect --id <uuid> [--json] [--url URL | --socket PATH]' +
      ' | nightscout admin rotate-signing --id <uuid> [--url URL | --socket PATH]' +
      ' | nightscout admin activity --id <uuid> [--url URL | --socket PATH]' +
      ' | nightscout admin <suspend|unsuspend|pause|unpause> --id <uuid> [--expected-version N] [--url URL | --socket PATH]' +
      ' | nightscout admin migrate <enroll|load|follow-on|follow-off|compare|route-multitenant|route-legacy|legacy-active|legacy-inactive|delivery-on|delivery-off|catch-up|retire|status> ...');
  } catch (error) {
    // Never echo a response body or an argument value: either could carry a secret.
    io.stderr.write('nightscout admin: ' + (error.usage ? error.message : (error.message || 'failed').replace(/[^\x20-\x7e]/g, '')) + '\n');
    return error.usage ? EX_USAGE : EX_UNAVAILABLE;
  }
}

module.exports = { run, parseArgs, seedRows, provisionRows, endpoint, MAX_BATCH };
