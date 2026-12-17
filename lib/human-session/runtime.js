'use strict';

const { createEngine } = require('./engine');
const { createProvider } = require('./provider');
const { createHumanHTTP, PREFIX } = require('./http');
const SINGLE = 'single';

function enabled (env) { return Array.isArray(env?.settings?.enable) && env.settings.enable.includes('oidc'); }
function settings (source = process.env) {
  const required = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_COOKIE_KEY', 'OIDC_ORIGIN'];
  if (required.some(name => typeof source[name] !== 'string' || !source[name])) throw new TypeError('Enabled OIDC requires explicit issuer, client ID, origin and cookie key');
  const key = Buffer.from(source.OIDC_COOKIE_KEY, 'base64');
  if (key.length !== 32 || key.toString('base64') !== source.OIDC_COOKIE_KEY) throw new TypeError('OIDC cookie key must be 32 canonical base64 bytes');
  const origin = new URL(source.OIDC_ORIGIN);
  if (origin.origin !== source.OIDC_ORIGIN || origin.protocol !== 'https:') throw new TypeError('OIDC origin must be an HTTPS origin');
  return { issuer: source.OIDC_ISSUER, clientId: source.OIDC_CLIENT_ID,
    clientSecret: source.OIDC_CLIENT_SECRET, signingAlgorithm: source.OIDC_SIGNING_ALGORITHM || 'RS256',
    origin: origin.origin, cookieKey: key };
}

async function compose ({ config, store, resolver, originFor, access }) {
  const provider = await createProvider({ issuer: config.issuer, clientId: config.clientId,
    clientSecret: config.clientSecret, signingAlgorithm: config.signingAlgorithm,
    redirectUri: config.origin + PREFIX + '/callback', requestEmail: config.requestEmail === true });
  const engine = createEngine({ store, access });
  const http = createHumanHTTP({ engine, provider, resolver, cookieKey: config.cookieKey,
    originFor: originFor || (() => config.origin) });
  return Object.freeze({ ...http, engine, provider, prefix: PREFIX });
}

// Single-site: the bindings live in <prefix>human_authority, each session in
// <prefix>human_sessions; each binding names a local
// authorization subject (<prefix>subjects) whose current roles apply. The
// operator's identity list and fallback roles are applied at start.
async function single ({ env, storage, authorization, source = process.env }) {
  if (!enabled(env)) return null;
  const config = settings(source);
  const accessConfig = require('./access-config');
  const access = accessConfig.loadHumanAccess({ source, mode: 'single', tenants: [SINGLE] });
  const list = require('./identity-list').loadIdentityList({ source, issuer: config.issuer });
  const prefix = env.authentication_collections_prefix === undefined ? 'auth_' : env.authentication_collections_prefix;
  if (typeof prefix !== 'string' || prefix.includes('\0')) throw new TypeError('Explicit human authority collection prefix required');
  const collection = storage.collection(prefix + 'human_authority');
  await require('./provision').provision({ collection, authorization: authorization?.storage, tenant: SINGLE, consumer: 'oidc',
    entries: list.entries, fallbackRoles: list.fallbackRoles,
    localKeys: accessConfig.localSigning(source) ? access.keyBindings.map(({ kid, purpose }) => ({ kid, purpose })) : null });
  const roles = require('./subject-roles').createSubjectRoles({ subjects: storage.collection(prefix + 'subjects'),
    roles: storage.collection(prefix + 'roles'), fallbackRoles: [...list.fallbackRoles] });
  const mongo = require('./mongo');
  // One document per human session (mongo.js); its indexes find a session by
  // token and remove expired ones.
  const sessions = storage.collection(prefix + 'human_sessions');
  await mongo.prepareSessions(sessions);
  const store = mongo.createMongoStore({ collection, sessions, tenant: SINGLE, consumer: 'oidc', roles });
  return compose({ config: { ...config, requestEmail: list.requestEmail }, store, access, resolver: { resolve: async () => SINGLE } });
}

module.exports = { enabled, settings, single, SINGLE };
