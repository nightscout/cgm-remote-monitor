'use strict';

// `nightscout admin migrate <verb>`: a thin client of the legacy move
// controller's internal HTTP operations on the admin listener
// (lib/legacy-move/rest.js). It prints the receipt the listener answers, as one
// JSON line, and holds no database, Vault or site credential.
//
//   nightscout admin migrate enroll  --id <uuid> --hostname <host> --legacy-upstream <origin> [--cohort L] [--source REF]
//                                    [--activity active|paused|suspended]   the legacy site's state, carried over (default active)
//   nightscout admin migrate load    (--id <uuid> | --cohort L | --ids FILE) [--source REF] [--window FROM/TO]
//   nightscout admin migrate compare (--id <uuid> | --cohort L | --ids FILE) [--window FROM/TO]
//   nightscout admin migrate <step> (--id <uuid> | --cohort L | --ids FILE)
//       step: follow-on, follow-off, route-multitenant, route-legacy, legacy-active,
//             legacy-inactive, delivery-on, delivery-off, catch-up, retire
//   nightscout admin migrate status  [--id <uuid> | --cohort L]
//   nightscout admin migrate status --tsv [--cohort L]   tenant ids on stdin (first column) unless --cohort:
//       one tab-separated line per tenant: tenant, state, active, follower_lag_ms,
//       comparison, comparison_age_s, last_ok (roadmap 4.10, operator workflow)
// Each step is independent and idempotent (roadmap 4.10); the order is the
// runbook's (docs/legacy-move-runbook.md).
//   common: [--url http://<private address>:<port> | --socket <path>] [--timeout MS]
//
// --ids names a file with one tenant id per line. Exit: 0 receipt ok; 1 receipt
// not ok (refused, or a tenant in the cohort refused); 64 usage; 69 the admin
// listener unavailable or answering without a receipt.
const fs = require('node:fs');
const path = require('node:path');
const { endpoint, call } = require('./admin-transport');
const { valid } = require('../../legacy-move/receipt');

const EX_USAGE = 64, EX_UNAVAILABLE = 69;
const VERBS = require('../../legacy-move/controller').VERBS;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const usageError = message => Object.assign(new Error(message), { usage: true });
const FLAGS = { '--id': 'id', '--cohort': 'cohort', '--ids': 'ids', '--hostname': 'hostname', '--legacy-upstream': 'legacyUpstream',
  '--source': 'source', '--window': 'window', '--activity': 'activity', '--url': 'url', '--socket': 'socket', '--timeout': 'timeout' };

function parse (verb, args) {
  if (!VERBS.includes(verb)) throw usageError('usage: nightscout admin migrate <' + VERBS.join('|') + '> (--id <uuid> | --cohort <label> | --ids <file>) [options]');
  const out = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--tsv') {
      if (verb !== 'status' || out.tsv) throw usageError('--tsv applies to status, once');
      out.tsv = true; continue;
    }
    const key = FLAGS[args[i]];
    if (!key) throw usageError('unknown argument ' + JSON.stringify(args[i]));
    if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw usageError(args[i] + ' needs a value');
    if (out[key] !== undefined) throw usageError(args[i] + ' given twice');
    out[key] = args[++i];
  }
  const selectors = ['id', 'cohort', 'ids'].filter(key => out[key] !== undefined);
  if (verb === 'enroll') {
    if (!out.id || out.ids || !out.hostname || !out.legacyUpstream) throw usageError('enroll needs --id, --hostname and --legacy-upstream');
  } else {
    if (selectors.length > 1 || (verb !== 'status' && selectors.length !== 1)) throw usageError(verb + ' needs one of --id, --cohort, --ids');
    if (out.hostname || out.legacyUpstream) throw usageError('--hostname and --legacy-upstream apply to enroll only');
    if (out.cohort !== undefined && verb === 'enroll') throw usageError('enroll takes one --id');
  }
  if (out.source !== undefined && !['enroll', 'load'].includes(verb)) throw usageError('--source applies to enroll and load');
  if (out.window !== undefined && !['compare', 'load'].includes(verb)) throw usageError('--window applies to compare and load');
  if (out.activity !== undefined && verb !== 'enroll') throw usageError('--activity applies to enroll');
  if (out.id !== undefined && !UUID.test(out.id)) throw usageError('--id must be a canonical lower-case UUID');
  if (out.timeout !== undefined) { out.timeout = Number(out.timeout); if (!Number.isSafeInteger(out.timeout) || out.timeout < 1 || out.timeout > 86400000) throw usageError('--timeout must be 1..86400000 ms'); }
  if (out.url && out.socket) throw usageError('give --url or --socket, not both');
  if (out.socket && !path.isAbsolute(out.socket)) throw usageError('--socket must be an absolute path');
  if (out.ids !== undefined) {
    let text; try { text = fs.readFileSync(out.ids, 'utf8'); } catch { throw usageError('cannot read --ids file'); }
    out.tenants = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (!out.tenants.length || out.tenants.some(id => !UUID.test(id))) throw usageError('--ids must list canonical lower-case UUIDs, one per line');
  }
  return out;
}

function request (verb, options) {
  const input = { ...(options.source !== undefined ? { source: options.source } : {}), ...(options.window !== undefined ? { window: options.window } : {}) };
  if (verb === 'enroll') return ['POST', '/v1/migration/tenants/' + options.id + '/enroll', { hostname: options.hostname, legacyUpstream: options.legacyUpstream,
    ...(options.cohort !== undefined ? { cohort: options.cohort } : {}), ...(options.activity !== undefined ? { activity: options.activity } : {}), ...input }];
  if (verb === 'status' && options.id) return ['GET', '/v1/migration/tenants/' + options.id];
  if (verb === 'status') return ['GET', '/v1/migration/status' + (options.cohort !== undefined ? '?cohort=' + encodeURIComponent(options.cohort) : '')];
  if (options.id) return ['POST', '/v1/migration/tenants/' + options.id + '/' + verb, input];
  return ['POST', '/v1/migration/cohort/' + verb, { ...(options.tenants ? { tenants: options.tenants } : { cohort: options.cohort }), ...input }];
}

// status --tsv: one line per tenant from its status rows.
const TSV = ['tenant', 'state', 'active', 'follower_lag_ms', 'comparison', 'comparison_age_s', 'last_ok'];
function tsvLine (tenant, rows) {
  const row = name => (rows || []).find(item => item.name === name);
  const detail = name => row(name) ? row(name).detail : null;
  const comparison = detail('comparison'), lag = detail('follower lag'), last = detail('last step');
  const cell = value => value === null || value === undefined ? '-' : String(value).replace(/[\t\n]/g, ' ');
  return [tenant, detail('state'), detail('route')?.to, lag && typeof lag === 'object' ? lag.lagMs : null,
    comparison && typeof comparison === 'object' ? comparison.verdict : comparison,
    comparison && typeof comparison === 'object' ? Math.round(comparison.ageMs / 1000) : null,
    last && typeof last === 'object' ? last.ok : null].map(cell).join('\t');
}
async function readStdin (stream) {
  let text = '';
  for await (const chunk of stream) { text += chunk; if (text.length > 16777216) throw usageError('stdin too large'); }
  const ids = text.split(/\r?\n/).map(line => line.split('\t')[0].trim()).filter(line => line && line !== 'tenant');
  if (ids.some(id => !UUID.test(id))) throw usageError('stdin must list canonical lower-case UUIDs, one per line');
  return ids;
}
async function statusTsv (options, io) {
  const target = endpoint(options, io.env || process.env);
  const timeout = options.timeout || 7200000;
  const rows = [];
  const answered = answer => {
    if (![200, 409].includes(answer.status) || !valid(answer.body)) throw new Error('admin listener answered ' + answer.status);
    return answer.body;
  };
  if (options.cohort !== undefined) {
    const body = answered(await call(target, 'GET', '/v1/migration/status?cohort=' + encodeURIComponent(options.cohort), undefined, timeout));
    for (const item of body.checked) if (UUID.test(item.name)) rows.push({ tenant: item.name, ok: item.ok, status: item.detail.status });
  } else {
    for (const tenant of options.id ? [options.id] : await readStdin(io.stdin || process.stdin)) {
      const body = answered(await call(target, 'GET', '/v1/migration/tenants/' + tenant, undefined, timeout));
      rows.push({ tenant, ok: body.ok, status: body.checked });
    }
  }
  io.stdout.write(TSV.join('\t') + '\n' + rows.map(row => tsvLine(row.tenant, row.status) + '\n').join(''));
  return rows.every(row => row.ok) ? 0 : 1;
}

async function run (args, io) {
  const [verb, ...rest] = args;
  try {
    const options = parse(verb, rest);
    if (options.tsv) return await statusTsv(options, io);
    if (verb === 'status' && options.tenants) throw usageError('status takes --id or --cohort');
    const target = endpoint(options, io.env || process.env);
    const [method, route, body] = request(verb, options);
    // Load and compare run tools that may take an hour.
    const answer = await call(target, method, route, body, options.timeout || 7200000);
    if (![200, 409].includes(answer.status) || !valid(answer.body)) {
      const code = typeof answer.body?.code === 'string' && /^[A-Z_]{1,80}$/.test(answer.body.code) ? answer.body.code : 'HTTP_' + answer.status;
      throw new Error('admin listener answered ' + answer.status + ' ' + code);
    }
    io.stdout.write(JSON.stringify(answer.body) + '\n');
    return answer.body.ok ? 0 : 1;
  } catch (error) {
    io.stderr.write('nightscout admin migrate: ' + (error.usage ? error.message : (error.message || 'failed').replace(/[^\x20-\x7e]/g, '')) + '\n');
    return error.usage ? EX_USAGE : EX_UNAVAILABLE;
  }
}

module.exports = { run, parse, request, VERBS, TSV };
