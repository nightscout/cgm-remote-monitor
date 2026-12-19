'use strict';

// The follower-lag signal in `status` (roadmap 4.10): the newest entry's date
// on each side, read as the comparator reads (comparator/site.js: API v1, the
// site's carried root secret on both sides, multitenant at its service address
// with the tenant's public Host). Returns { legacyNewest, multitenantNewest,
// lagMs }; never a record's value.
const site = require('./comparator/site');

function create ({ multitenantUrl, rootSecret, transport }) {
  if (typeof rootSecret !== 'function' || typeof multitenantUrl !== 'string') throw new TypeError('lag requires multitenantUrl and rootSecret');
  const newest = async reader => {
    const [row] = await reader.list('/api/v1/entries.json', {}, 1);
    return row && Number.isFinite(row.date) ? row.date : null;
  };
  const iso = ms => ms === null ? null : new Date(ms).toISOString();
  return async function lag (record) {
    const credential = String(await rootSecret(record.tenant)).trim();
    const [legacyNewest, multitenantNewest] = await Promise.all([
      newest(site.create({ url: record.legacyUpstream, credential, transport, timeoutMs: 10000 })),
      newest(site.create({ url: multitenantUrl, credential, host: record.hostname, transport, timeoutMs: 10000 }))]);
    return { legacyNewest: iso(legacyNewest), multitenantNewest: iso(multitenantNewest),
      lagMs: legacyNewest === null || multitenantNewest === null ? null : Math.max(0, legacyNewest - multitenantNewest) };
  };
}

module.exports = { create };
