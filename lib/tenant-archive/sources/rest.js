'use strict';

// Legacy REST source adapter: API v1 reads with the site's own credential
// (api-secret, api-secret-sha1 or token), through the comparator's read-only
// site client and window reader, so the loader and the comparator read a site
// the same way. A whole collection is read in spans from the oldest record
// forward; each span is split until no read fills its page.
//
// API v1 renders every _id as text. A 24-hex lowercase _id is taken to be an
// ObjectId (what every legacy writer stores); a client-supplied 24-hex string
// _id cannot be told apart over REST. A record whose time field is absent or
// does not parse lies outside every span and is not read: API v1 answers 500
// to find[created_at][$exists]=false (measured, core b7b7c3123). The MongoDB
// adapter keeps the kind and reads every record.
const { ObjectId } = require('mongodb');
const createSite = require('../../legacy-move/comparator/site');
const comparator = require('../../legacy-move/comparator');

const SPAN = 14 * 86400000;
const HEX = /^[0-9a-f]{24}$/;
const failure = code => Object.assign(new Error(code), { code });

function create ({ url, credential, kind = 'api-secret', pageSize = 10000, now = Date.now }) {
  let site;
  try { site = createSite.create({ url, credential, kind }); } catch (error) { throw failure(error.code === 'COMPARE_CREDENTIAL_KIND' ? 'LOAD_SOURCE_CREDENTIAL_KIND' : error.code === 'COMPARE_CREDENTIAL' ? 'LOAD_SOURCE_CREDENTIAL' : 'LOAD_SOURCE_URL'); }
  const typed = doc => (doc && typeof doc._id === 'string' && HEX.test(doc._id) ? { ...doc, _id: new ObjectId(doc._id) } : doc);
  const timeOf = (spec, doc) => {
    const v = doc && doc[spec.field];
    const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
    return Number.isFinite(ms) ? ms : null;
  };

  async function * documents (domain, window) {
    const spec = comparator.COLLECTIONS[domain];
    if (spec.whole) { for (const doc of await comparator.readWindow(site, spec, null, pageSize)) yield typed(doc); return; }
    const stamp = ms => spec.numeric ? ms : new Date(ms).toISOString();
    const ordered = rows => rows.map(doc => [timeOf(spec, doc), doc]).sort((x, y) => (x[0] ?? 0) - (y[0] ?? 0)).map(([, doc]) => typed(doc));
    if (window) { for (const doc of ordered(await comparator.readWindow(site, spec, window, pageSize))) yield doc; return; }
    // The oldest record: step back at least a span per probe, jumping over gaps.
    const end = now() + 86400000;
    let from = end;
    for (;;) {
      const older = await site.list(spec.resource, { [spec.field]: { $lt: stamp(from) } }, 1);
      if (!older.length) break;
      const t = timeOf(spec, older[0]);
      from = Math.min(from - SPAN, t === null ? from - SPAN : t);
    }
    for (let start = from; start < end; start += SPAN) {
      for (const doc of ordered(await comparator.readWindow(site, spec, { from: start, to: Math.min(start + SPAN, end) }, pageSize))) yield doc;
    }
  }

  return { documents, describe: { adapter: 'rest', kind, origin: site.origin, coverage: 'rest-projection',
    identityInference: 'lowercase 24-hex strings inferred as ObjectId', timeCoverage: 'incomplete' }, close: async () => {} };
}

module.exports = { create };
