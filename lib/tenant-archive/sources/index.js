'use strict';

// The source adapter for `--source`: a mongodb:// URL (the per-tenant user or
// the cluster read role, by NS_LOAD_SOURCE_CREDENTIAL_KIND) or a legacy site's
// https:// origin (API v1). The credential never comes from a flag.
function open (source, env = process.env, controls = {}) {
  const credential = env.NS_LOAD_SOURCE_CREDENTIAL;
  const kind = env.NS_LOAD_SOURCE_CREDENTIAL_KIND;
  const protocol = /^([a-z+]+):/.exec(String(source || ''));
  if (protocol && ['mongodb', 'mongodb+srv'].includes(protocol[1])) {
    let collections;
    try { collections = JSON.parse(env.NS_LOAD_SOURCE_COLLECTIONS || '{}'); }
    catch { throw Object.assign(new Error('LOAD_SOURCE_COLLECTIONS'), { code: 'LOAD_SOURCE_COLLECTIONS' }); }
    return require('./mongo').create({ url: source, credential, kind: kind || 'mongodb-tenant', collections,
      decode: controls.defaultBsonPromotion ? {} : undefined });
  }
  if (protocol && ['http', 'https'].includes(protocol[1])) return require('./rest').create({ url: source, credential, kind: kind || 'api-secret' });
  throw Object.assign(new Error('LOAD_SOURCE_URL'), { code: 'LOAD_SOURCE_URL' });
}

module.exports = { open };
