'use strict';

const { createHash } = require('node:crypto');
const fail = code => Object.assign(new Error(code), { code });
const clone = value => JSON.parse(JSON.stringify(value));
const NAME = /^[A-Za-z0-9_-]{1,128}$/;
const HASH = /^[a-f0-9]{64}$/;
// Per session: tokens kept after expired ones are pruned. Per person: live
// sessions kept; at the limit the person's oldest session gives way. Fallback
// sessions (anyone with an account at the issuer) share one such limit.
const MAX_TOKENS = 128, MAX_PRINCIPALS = 64, MAX_SUBJECT_SESSIONS = 32, MAX_FALLBACK_SESSIONS = 32;
// The provider accepts a logout token only within 300 s of its iat
// (provider.js verifyLogout), so an older remembered event protects nothing.
const LOGOUT_WINDOW = 300;
const WRITE = { writeConcern: { w: 'majority', j: true, wtimeoutMS: 1000 } };
const READ = { readPreference: 'primary', readConcern: { level: 'majority' } };
const MAX_BYTES = 8 * 1024 * 1024;
const EMAIL = /^[^\s@]{1,256}@[^\s@]{1,255}$/;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const authorityId = tenant => hash(['single-site-human-authority-v1', tenant]);
// A principal is keyed on the issuer and the provider's subject. An email key is
// a separate namespace that also carries the issuer, so the same address from a
// second issuer never selects it.
const principalId = (tenant, issuer, subject) => hash([tenant, issuer, subject]);
const emailPrincipalId = (tenant, issuer, email) => hash([tenant, issuer, 'verified-email', email]);
const normalEmail = value => typeof value === 'string' && value.length <= 320 && EMAIL.test(value) &&
  !value.split('').some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ? value.toLowerCase() : null;
// Signed-in people with no binding share no local subject: each gets a stable
// derived name so sessions and audit stay per person.
const fallbackSubject = (tenant, issuer, subject) => 'oidc-' + hash(['single-site-oidc-fallback-v1', tenant, issuer, subject]).slice(0, 40);
const pair = key => key.kid + ':' + key.purpose;
const keyed = (principal, tenant) => typeof principal.issuer === 'string' && principal.issuer.length > 0 && (
  typeof principal.providerSubject === 'string' && principal.email === undefined &&
    principal.id === principalId(tenant, principal.issuer, principal.providerSubject) ||
  principal.providerSubject === undefined && normalEmail(principal.email) === principal.email &&
    principal.id === emailPrincipalId(tenant, principal.issuer, principal.email));

function validateDocument (document, tenant) {
  if (!document || document._id !== authorityId(tenant) || document.tenant !== tenant ||
      !Number.isSafeInteger(document.revision) || document.revision < 1 ||
      !Array.isArray(document.keys) || document.keys.length > 128 ||
      document.keys.some(key => !key || !NAME.test(key.kid) || !['data', 'management'].includes(key.purpose) || typeof key.active !== 'boolean') ||
      new Set(document.keys.map(pair)).size !== document.keys.length ||
      !Array.isArray(document.principals) || document.principals.length > MAX_PRINCIPALS ||
      document.principals.some(principal => !principal || !keyed(principal, tenant) ||
        !NAME.test(principal.subject) || !NAME.test(principal.consumer) || typeof principal.enabled !== 'boolean' ||
        !Number.isSafeInteger(principal.generation) || principal.generation < 1 ||
        !Number.isSafeInteger(principal.credentialGeneration) || principal.credentialGeneration < 1 ||
        !Array.isArray(principal.purposes) || principal.purposes.some(purpose => !['data', 'management'].includes(purpose))) ||
      new Set(document.principals.map(principal => principal.id)).size !== document.principals.length ||
      !Array.isArray(document.logoutEvents) ||
      document.logoutEvents.some(event => !event || !Number.isSafeInteger(event.issuedAt)) ||
      Buffer.byteLength(JSON.stringify(document)) > MAX_BYTES) throw fail('HUMAN_SESSION_UNAVAILABLE');
}

function validateSession (stored, tenant) {
  if (!stored || !NAME.test(stored._id) || stored.tenant !== tenant ||
      !Number.isSafeInteger(stored.revision) || stored.revision < 1 || !(stored.expireAt instanceof Date) ||
      !Array.isArray(stored.tokens) || stored.tokens.length > MAX_TOKENS ||
      stored.tokens.some(token => !token || !HASH.test(token.hash) || !NAME.test(token.kid) ||
        !Number.isSafeInteger(token.expiresAt) || !Number.isSafeInteger(token.issuedAt))) throw fail('HUMAN_SESSION_UNAVAILABLE');
}

// The earlier of the idle and absolute limits; the expiry index removes the
// session document once it passes.
const expiry = session => new Date(Math.min(session.idleExpiresAt, session.absoluteExpiresAt) * 1000);

// Indexes of the sessions collection, each named for what it serves.
async function prepareSessions (sessions) {
  // Every human request finds its session by the hash of the presented token.
  await sessions.createIndex({ 'tokens.hash': 1 }, { name: 'human_session_token' });
  // A session past its idle or absolute limit is removed (MongoDB TTL).
  await sessions.createIndex({ expireAt: 1 }, { name: 'human_session_expiry', expireAfterSeconds: 0 });
}

// The private single-site authority document holds the accepted keys, the
// human principal bindings and the recent provider logout events; it is
// written at start (provision.js) and by provider logout. Each session is its
// own document in `sessions`, so unrelated sessions never contend, and a
// read-only operation writes nothing: it reads the authority and its session
// and decides. A write touches only its session: login inserts it, renewal
// replaces it under its own revision, management activity raises its idle
// limit, logout marks it inactive. This is separate from clinical storage's
// SINGLE_TENANT scope. No multi-document transaction is required.
// A principal names a local authorization subject; its permissions are that
// subject's roles as they stand at each operation (roles.forSubject), never a
// copy kept on the principal. roles.fallback, when configured, supplies the
// current permissions for a signed-in identity with no binding.
function createMongoStore ({ collection, sessions, tenant, consumer, roles }) {
  if (!collection || ['findOne', 'findOneAndReplace'].some(method => typeof collection[method] !== 'function') ||
      !sessions || ['findOne', 'find', 'insertOne', 'updateOne', 'updateMany', 'findOneAndReplace', 'deleteMany']
        .some(method => typeof sessions[method] !== 'function') ||
      tenant !== 'single' ||
      typeof consumer !== 'string' || !NAME.test(consumer) ||
      !roles || typeof roles.forSubject !== 'function' || roles.fallback !== null && typeof roles.fallback !== 'function') {
    throw new TypeError('Human authority requires the fixed private single binding, a sessions collection, a trusted consumer and current subject roles');
  }
  function match (principals, identity) {
    if (!identity) return null;
    const bySubject = principals.find(principal => principal.providerSubject !== undefined &&
      principal.id === principalId(tenant, identity.issuer, identity.subject));
    if (bySubject) return bySubject;
    const email = identity.emailVerified === true ? normalEmail(identity.email) : null;
    return email && principals.find(principal => principal.email !== undefined &&
      principal.id === emailPrincipalId(tenant, identity.issuer, email)) || null;
  }
  const validate = document => validateDocument(document, tenant);
  const read = () => collection.findOne({ _id: authorityId(tenant), tenant }, READ);
  // Keeps at most `limit - 1` live sessions matching `filter`, removing the
  // oldest, so the session about to be inserted fits. Sessions that are
  // inactive or past their limits are removed as well.
  async function giveWay (filter, limit, at) {
    const found = await sessions.find({ tenant, ...filter }, { projection: { _id: 1, createdAt: 1, active: 1, expireAt: 1 }, ...READ }).toArray();
    const live = found.filter(session => session.active === true && session.expireAt instanceof Date && session.expireAt.getTime() > at * 1000)
      .sort((a, b) => a.createdAt - b.createdAt);
    const remove = found.filter(session => !live.includes(session)).concat(live.slice(0, Math.max(0, live.length - limit + 1)));
    if (remove.length) await sessions.deleteMany({ tenant, _id: { $in: remove.map(session => session._id) } }, WRITE);
  }
  function stored (value, principal, tokens, revision) {
    const { id, ...rest } = clone(value);
    delete rest.principalId; delete rest.fallback; delete rest.revision;
    return { _id: id, ...rest, principalId: principal.id, ...(principal.fallback ? { fallback: true } : {}),
      tokens, revision, expireAt: expiry(value) };
  }
  return Object.freeze({
    async transaction (request, work) {
      if (!request || request.tenant !== tenant || typeof work !== 'function' ||
          !Array.isArray(request.keyIds) || request.keyIds.length > 2 || request.keyIds.some(key => !key ||
            !NAME.test(key.kid) || !['data', 'management'].includes(key.purpose))) throw fail('HUMAN_SESSION_REFUSED');
      if (!request.identity && !HASH.test(request.tokenHash)) throw fail('HUMAN_SESSION_REFUSED');
      try {
        for (let attempt = 0; attempt < 8; attempt++) {
          const document = await read();
          if (!document) return work({ session: null, token: null, authority: null });
          validate(document);
          const found = request.tokenHash ? await sessions.findOne({ tenant, 'tokens.hash': request.tokenHash }, READ) : null;
          if (found) validateSession(found, tenant);
          const savedToken = found && found.tokens.find(token => token.hash === request.tokenHash);
          const identity = request.identity || found && { issuer: found.issuer, subject: found.providerSubject,
            email: found.verifiedEmail || null, emailVerified: typeof found.verifiedEmail === 'string' };
          const keyActive = request.keyIds.every(required => document.keys.some(key => key.kid === required.kid && key.purpose === required.purpose && key.active));
          const bound = match(document.principals, identity);
          let principal = null, authority = null;
          if (bound) {
            // Current roles of the bound subject; a removed subject grants nothing.
            const groups = await roles.forSubject(bound.subject);
            principal = bound;
            authority = { active: bound.enabled && bound.consumer === consumer && Array.isArray(groups),
              subject: bound.subject, consumer: bound.consumer, purposes: bound.purposes,
              permissionGroups: Array.isArray(groups) ? groups : [], generation: bound.generation,
              credentialGeneration: bound.credentialGeneration, keyActive };
          } else if (identity && roles.fallback) {
            const groups = await roles.fallback();
            principal = { id: principalId(tenant, identity.issuer, identity.subject), fallback: true,
              subject: fallbackSubject(tenant, identity.issuer, identity.subject) };
            authority = { active: Array.isArray(groups), subject: principal.subject, consumer, purposes: ['data'],
              permissionGroups: Array.isArray(groups) ? groups : [], generation: 1, credentialGeneration: 1, keyActive };
          }
          let session = null;
          if (found) {
            session = { id: found._id, ...clone(found) };
            for (const stored of ['_id', 'tokens', 'revision', 'expireAt']) delete session[stored];
          }
          let write = null;
          const tx = {
            session, token: savedToken ? { ...savedToken } : null,
            authority,
            async save (value, token) {
              if (!principal || value.tenant !== tenant || value.subject !== principal.subject) throw fail('HUMAN_SESSION_REFUSED');
              write = { kind: 'save', value: clone(value), token: token ? { ...token } : null };
            },
            async revoke () { if (found) write = { kind: 'revoke' }; }
          };
          const outcome = await work(tx);
          if (!write) return outcome;
          if (write.kind === 'revoke') {
            await sessions.updateOne({ _id: found._id, tenant }, { $set: { active: false }, $inc: { revision: 1 } }, WRITE);
            return outcome;
          }
          const { value, token } = write;
          if (found && value.id === found._id && !token) {
            // Management activity: only the idle limit moves, never back.
            const result = await sessions.updateOne({ _id: found._id, tenant, active: true },
              { $max: { idleExpiresAt: value.idleExpiresAt, expireAt: expiry(value) } }, WRITE);
            if (result.matchedCount !== 1) throw fail('HUMAN_SESSION_REFUSED');
            return outcome;
          }
          if (!token) throw fail('HUMAN_SESSION_REFUSED');
          if (found && value.id === found._id) {
            // Renewal: tokens past their expiry are pruned; at the limit the
            // oldest gives way. Replaced under the session's own revision, so a
            // logout committed meanwhile is never undone.
            let tokens = found.tokens.filter(existing => existing.expiresAt > token.issuedAt);
            const known = tokens.find(existing => existing.hash === token.hash);
            if (known && (known.kid !== token.kid || known.expiresAt !== token.expiresAt || known.issuedAt !== token.issuedAt)) throw fail('HUMAN_SESSION_REFUSED');
            if (!known) tokens.push(token);
            tokens = tokens.sort((a, b) => a.issuedAt - b.issuedAt).slice(-MAX_TOKENS);
            const next = stored(value, principal, tokens, found.revision + 1);
            if (JSON.stringify({ ...next, revision: found.revision }) === JSON.stringify(found)) return outcome;
            if (Buffer.byteLength(JSON.stringify(next)) > MAX_BYTES) throw fail('HUMAN_SESSION_CAPACITY');
            if (await sessions.findOneAndReplace({ _id: found._id, tenant, revision: found.revision, active: true }, next,
              { returnDocument: 'after', includeResultMetadata: false, ...WRITE })) return outcome;
            continue;
          }
          if (found) throw fail('HUMAN_SESSION_REFUSED');
          // A new session. At the per-person limit the person's oldest session
          // gives way rather than refusing sign-in; fallback sessions also share
          // one limit, so strangers never crowd out listed people.
          await giveWay({ principalId: principal.id }, MAX_SUBJECT_SESSIONS, token.issuedAt);
          if (principal.fallback) await giveWay({ fallback: true }, MAX_FALLBACK_SESSIONS, token.issuedAt);
          await sessions.insertOne(stored(value, principal, [token], 1), WRITE);
          return outcome;
        }
        throw fail('HUMAN_SESSION_UNAVAILABLE');
      } catch (error) {
        if (typeof error.code === 'string' && error.code.startsWith('HUMAN_')) throw error;
        throw fail('HUMAN_SESSION_UNAVAILABLE');
      }
    },
    async revokeProvider ({ tenant: requestedTenant, issuer, eventId, issuedAt, providerSession, subject, at }) {
      if (requestedTenant !== tenant || !Number.isSafeInteger(at)) throw fail('HUMAN_SESSION_REFUSED');
      try {
        let revoked = 0;
        for (let attempt = 0; attempt < 8; attempt++) {
          const document = await read();
          if (!document) return Object.freeze({ revoked: 0, replayed: false });
          validate(document);
          if (document.logoutEvents.some(event => event.issuer === issuer && event.eventId === eventId)) return Object.freeze({ revoked, replayed: revoked === 0 });
          // Revoke first: if remembering the event then fails, a retry by the
          // provider revokes again rather than being taken for a replay.
          const result = await sessions.updateMany({ tenant, issuer, active: true, createdAt: { $lte: issuedAt },
            ...(subject ? { providerSubject: subject } : {}), ...(providerSession ? { providerSession } : {}) },
          { $set: { active: false }, $inc: { revision: 1 } }, WRITE);
          revoked += result.modifiedCount;
          const next = clone(document);
          next.logoutEvents = next.logoutEvents.filter(event => event.issuedAt > at - LOGOUT_WINDOW);
          next.logoutEvents.push({ issuer, eventId, issuedAt });
          next.revision++;
          if (Buffer.byteLength(JSON.stringify(next)) > MAX_BYTES) throw fail('HUMAN_SESSION_CAPACITY');
          if (await collection.findOneAndReplace({ _id: document._id, tenant, revision: document.revision }, next,
            { returnDocument: 'after', includeResultMetadata: false, ...WRITE })) return Object.freeze({ revoked, replayed: false });
        }
        throw fail('HUMAN_SESSION_UNAVAILABLE');
      } catch (error) {
        if (typeof error.code === 'string' && error.code.startsWith('HUMAN_')) throw error;
        throw fail('HUMAN_SESSION_UNAVAILABLE');
      }
    }
  });
}

module.exports = { createMongoStore, prepareSessions, authorityId, principalId, emailPrincipalId, normalEmail, fallbackSubject,
  validateDocument, validateSession, MAX_TOKENS, MAX_PRINCIPALS, MAX_SUBJECT_SESSIONS, MAX_FALLBACK_SESSIONS, LOGOUT_WINDOW, MAX_BYTES };
