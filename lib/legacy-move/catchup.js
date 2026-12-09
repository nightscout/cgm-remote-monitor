'use strict';

// The one-shot catch-up step (roadmap sections 4.6 and 4.10): copy what multitenant
// holds beyond the legacy site's newest records into the legacy site, with
// the tenant connector frame (nightscout-connect's Nightscout source joined to
// its Nightscout REST output) pointed the other way: source = the multitenant
// service with Host = the tenant's public name, output = the legacy origin.
// Frames repeat until one copies no records (at most maxFrames): no entries,
// treatments or device statuses, and at most the one profile the Nightscout
// source reads on every poll (its newest; nightscout-connect
// lib/sources/nightscout.js), which is never 'nothing'. Both ends accept
// the site's carried root secret. There is no continuous reverse follow: the
// `catch-up` step runs this once each time it is called.
const { receipt } = require('./receipt');

async function run ({ tenant, multitenant, host, legacy, credential, frame = require('../tenant-connector/frame'), maxFrames = 50, now = Date.now }) {
  const connector = frame.create({ tenant, endpoint: new URL(multitenant + '/'), sourceHost: host, api: legacy + '/', host: new URL(legacy).host,
    credential, credentialKind: 'api-secret', writeCredential: credential, collections: ['entries', 'treatments', 'devicestatus', 'profiles'] });
  const totals = { entries: 0, treatments: 0, devicestatus: 0, profiles: 0 };
  let frames = 0;
  try {
    while (frames < maxFrames) {
      const { counts } = await connector.run(); frames++;
      for (const key of Object.keys(totals)) totals[key] += counts[key] || 0;
      if (!counts.entries && !counts.treatments && !counts.devicestatus && (counts.profiles || 0) <= 1) {
        return receipt({ verb: 'catchup', tenant, ok: true, checked: [{ name: 'copied', ok: true, detail: { frames, ...totals } }], at: now() });
      }
    }
    return receipt({ verb: 'catchup', tenant, ok: false, checked: [{ name: 'copied', ok: false, detail: { frames, ...totals, reason: 'maxFrames reached' } }], next: 'catchup', at: now() });
  } catch (error) {
    return receipt({ verb: 'catchup', tenant, ok: false, checked: [{ name: 'frame', ok: false, detail: { frames, ...totals, code: error.code || 'CONNECTOR_FRAME_FAILED', status: error.status ?? null } }], next: 'catchup', at: now() });
  }
}

module.exports = { run };
