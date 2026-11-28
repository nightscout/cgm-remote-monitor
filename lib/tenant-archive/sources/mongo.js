'use strict';

// MongoDB source adapter. One adapter serves both credential shapes; only the
// credential differs (legacy-move-credentials):
//   mongodb-tenant          the tenant's own database user (authSource = the database)
//   mongodb-cluster-reader  a cluster-wide read role (authSource = admin)
// The URL names host and database and carries no user or password; the
// credential `user:password` comes from NS_LOAD_SOURCE_CREDENTIAL. Reads only.
// The driver's default promotion is kept (Int32, Double and safe Long become
// numbers); every other BSON value reaches ../transform.js and is refused there.
const { MongoClient } = require('mongodb');

const KINDS = Object.freeze(['mongodb-tenant', 'mongodb-cluster-reader']);
const MARGIN = 14 * 3600000;
const failure = code => Object.assign(new Error(code), { code });

function create ({ url, credential, kind, batchSize = 5000 }) {
  let parsed;
  try { parsed = new URL(url); } catch { throw failure('LOAD_SOURCE_URL'); }
  if (!['mongodb:', 'mongodb+srv:'].includes(parsed.protocol) || parsed.username || parsed.password) throw failure('LOAD_SOURCE_URL');
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!/^[A-Za-z0-9_-]{1,63}$/.test(database)) throw failure('LOAD_SOURCE_DATABASE');
  if (!KINDS.includes(kind)) throw failure('LOAD_SOURCE_CREDENTIAL_KIND');
  const split = typeof credential === 'string' ? credential.indexOf(':') : -1;
  if (split < 1) throw failure('LOAD_SOURCE_CREDENTIAL');
  const client = new MongoClient(url, {
    auth: { username: credential.slice(0, split), password: credential.slice(split + 1) },
    authSource: kind === 'mongodb-tenant' ? database : 'admin',
    readPreference: 'secondaryPreferred', appName: 'nightscout-load', serverSelectionTimeoutMS: 15000
  });
  let connected = null;
  const db = async () => { connected = connected || client.connect(); await connected; return client.db(database); };

  function filter (domain, window) {
    if (!window) return {};
    if (domain === 'entries') return { date: { $gte: window.from, $lt: window.to } };
    // created_at is text on every supported writer; a Date-typed value is read too.
    const a = window.from - MARGIN, b = window.to + MARGIN;
    return { $or: [{ created_at: { $gte: new Date(a).toISOString(), $lt: new Date(b).toISOString() } }, { created_at: { $gte: new Date(a), $lt: new Date(b) } }] };
  }

  async function * documents (domain, window) {
    const collection = (await db()).collection(domain);
    // Whole collections in _id order (the source's insertion order for ObjectIds);
    // a window in the server's order (the export keeps source order as resend order).
    const cursor = collection.find(filter(domain, window), { batchSize, ...(window ? {} : { sort: { _id: 1 } }) });
    try {
      for await (const doc of cursor) yield doc;
    } finally {
      await cursor.close();
    }
  }

  return { documents, describe: { adapter: 'mongodb', kind, database }, close: () => client.close() };
}

module.exports = { create, KINDS };
