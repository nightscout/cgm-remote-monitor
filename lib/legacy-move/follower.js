'use strict';

// The legacy move follower: the tenant connector (lib/tenant-connector/frame.js,
// nightscout-connect's Nightscout source joined to its Nightscout REST output)
// run in the admin role for one tenant, in either direction:
//   forward  legacy -> multitenant: source the legacy origin; write to the
//            multitenant service with Host = the tenant's public name
//   reverse  multitenant -> legacy: source the multitenant service with Host =
//            the public name; write to the legacy origin
// Both ends accept the site's carried root secret (decision
// legacy-move-credentials), read per tenant from `credentials(tenant)`.
//
// One direction per tenant at a time: start refuses while the other runs, and
// stop resolves only after an in-flight frame has settled, so no write of the
// stopped direction lands after it. Health per tenant: running, the start of
// the current run of successful frames (healthySince), the last frame, and the
// failing code while frames fail.
const DEFAULT_COLLECTIONS = Object.freeze(['entries', 'treatments', 'devicestatus', 'profiles']);
const fail = code => Object.assign(new Error(code), { code });

function create ({ credentials, pollMs, frame = require('../tenant-connector/frame'), collections = DEFAULT_COLLECTIONS,
  now = Date.now, schedule = { setInterval, clearInterval }, log = () => {} }) {
  if (typeof credentials !== 'function' || !Number.isSafeInteger(pollMs) || pollMs < 100) throw new TypeError('follower requires credentials and pollMs');
  const running = new Map();

  function build (tenant, direction, { hostname, legacy, multitenant }, secret) {
    const common = { tenant, credential: secret, credentialKind: 'api-secret', writeCredential: secret, collections,
      onRefusal: ({ phase, status }) => log('warn', tenant, direction + ' refusal ' + phase + ':' + status) };
    if (direction === 'forward') return frame.create({ ...common, endpoint: new URL(legacy + '/'), api: multitenant + '/', host: hostname });
    return frame.create({ ...common, endpoint: new URL(multitenant + '/'), sourceHost: hostname, api: legacy + '/', host: new URL(legacy).host });
  }

  async function tick (row) {
    if (row.inflight) return;
    row.inflight = (async () => {
      try {
        await row.connector.run();
        row.lastSuccessAt = now();
        if (row.error) { row.error = null; row.healthySince = row.lastSuccessAt; }
      } catch (error) {
        row.error = typeof error.code === 'string' ? error.code : 'CONNECTOR_FRAME_FAILED';
        row.healthySince = null;
      }
    })();
    try { await row.inflight; } finally { row.inflight = null; }
  }

  return Object.freeze({
    async start (tenant, direction, endpoints) {
      if (!['forward', 'reverse'].includes(direction)) throw fail('MIGRATION_INPUT_INVALID');
      const current = running.get(tenant);
      if (current && current.direction === direction) return;
      if (current) throw fail('MIGRATION_FOLLOWERS_EXCLUSIVE');
      const connector = build(tenant, direction, endpoints, String(await credentials(tenant)).trim());
      const row = { direction, connector, startedAt: now(), healthySince: now(), lastSuccessAt: null, error: null, inflight: null };
      row.timer = schedule.setInterval(() => { tick(row); }, pollMs);
      running.set(tenant, row);
      tick(row);
    },
    async stop (tenant, direction) {
      const row = running.get(tenant);
      if (!row || row.direction !== direction) return;
      schedule.clearInterval(row.timer);
      running.delete(tenant);
      if (row.inflight) await row.inflight.catch(() => {});
    },
    async status (tenant) {
      const row = running.get(tenant);
      return Object.fromEntries(['forward', 'reverse'].map(direction => [direction, row && row.direction === direction
        ? { running: true, healthySince: row.healthySince, lastSuccessAt: row.lastSuccessAt, error: row.error }
        : { running: false }]));
    },
    async close () { for (const [tenant, row] of [...running]) await this.stop(tenant, row.direction); }
  });
}

// The product credential source: one file per tenant, named by the tenant id,
// holding the site's root secret (a mounted Kubernetes Secret in a deployment).
function fileCredentials (dir) {
  const fs = require('node:fs'), path = require('node:path');
  return async tenant => {
    if (!/^[0-9a-f-]{36}$/.test(tenant)) throw fail('MIGRATION_INPUT_INVALID');
    try { return fs.readFileSync(path.join(dir, tenant), 'utf8').trim(); } catch { throw fail('MIGRATION_CREDENTIAL_MISSING'); }
  };
}

module.exports = { create, fileCredentials, DEFAULT_COLLECTIONS };
