'use strict';

// The source URL names the database and carries no credential. Physical
// aliases, when supplied, bind a source installation to the portable names.
const { MongoClient } = require('mongodb');
const { DOMAINS } = require('../format');

const KINDS = Object.freeze(['mongodb-tenant', 'mongodb-cluster-reader']);
const BSON_TYPES = Object.freeze({ promoteValues: false, promoteLongs: false, promoteBuffers: false, bsonRegExp: true });
const failure = code => Object.assign(new Error(code), { code });

function physicalNames (aliases) {
  if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases) ||
    Object.entries(aliases).some(([domain, name]) => !DOMAINS.includes(domain) || typeof name !== 'string' ||
      !name || name.includes('\0') || name.startsWith('system.'))) throw failure('LOAD_SOURCE_COLLECTIONS');
  return Object.fromEntries(DOMAINS.map(domain => [domain, aliases[domain] || domain]));
}

function create ({ url, credential, kind, collections = {}, batchSize = 5000, decode = BSON_TYPES }) {
  let parsed;
  try { parsed = new URL(url); } catch { throw failure('LOAD_SOURCE_URL'); }
  if (!['mongodb:', 'mongodb+srv:'].includes(parsed.protocol) || parsed.username || parsed.password) throw failure('LOAD_SOURCE_URL');
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!/^[A-Za-z0-9_-]{1,63}$/.test(database)) throw failure('LOAD_SOURCE_DATABASE');
  if (!KINDS.includes(kind)) throw failure('LOAD_SOURCE_CREDENTIAL_KIND');
  const split = typeof credential === 'string' ? credential.indexOf(':') : -1;
  if (split < 1) throw failure('LOAD_SOURCE_CREDENTIAL');
  const names = physicalNames(collections);
  const client = new MongoClient(url, {
    auth: { username: credential.slice(0, split), password: credential.slice(split + 1) },
    authSource: kind === 'mongodb-tenant' ? database : 'admin',
    readPreference: 'secondaryPreferred', appName: 'nightscout-load', serverSelectionTimeoutMS: 15000
  });
  let connected = null;
  const db = async () => { connected = connected || client.connect(); await connected; return client.db(database); };

  async function * documents (domain) {
    // Date fields can require transfer normalization. A numeric/string range
    // predicate here would omit alternate time representations before we can
    // decide which documents a repair is allowed to replace.
    const collection = (await db()).collection(names[domain]);
    const cursor = collection.find({}, { ...decode, batchSize, sort: { _id: 1 } });
    try {
      yield * cursor;
    } finally {
      await cursor.close();
    }
  }

  return { documents, describe: { adapter: 'mongodb', kind, database, collections: names, coverage: 'typed-scan' }, close: () => client.close() };
}

module.exports = { create, KINDS };
