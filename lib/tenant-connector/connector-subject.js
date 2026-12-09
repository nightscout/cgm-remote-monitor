'use strict';

// The per-tenant connector subject (roadmap 4.10, "Rulings after LM-K2"): the
// tenant's connectors (the follow connector and the vendor source its
// environment names) write as this subject, holding read and create, never as
// the root secret. It is the single-site pattern: nightscout-connect uses the
// API secret once to create or reuse its subject, then works with that
// subject's token (nightscout-connect lib/sources/nightscout.js:147-180).
//
// Provisioning creates the role, the subject and the connector secret
// WRITE_REF (the subject's token) for every tenant, in the tenant's
// provisioning transaction (lib/tenant-registry/provision.js), so any tenant's
// environment vendor source can write. The legacy move's enroll keeps adding
// them to its credential import (idempotent; existing subjects are kept) and
// its secret entry (an existing reference is kept), which covers a tenant
// provisioned before provisioning created them. The token is the shipping
// subject token, derived from the tenant's root exactly as a single site
// derives it, so only the identity that holds the root (provisioning, the
// admin role) computes it; vcpool only ever decrypts the token.
const legacyVerifiers = require('../secrets/legacy-verifiers');

const WRITE_REF = 'connector-writer';
const ROLE = Object.freeze({ name: 'connector-writer', permissions: Object.freeze(['api:*:read', 'api:*:create']) });
const SUBJECT = Object.freeze({ id: 'nightscout-connect-writer', name: 'nightscout-connect-writer', roles: Object.freeze([ROLE.name]),
  notes: 'Used by the tenant connector to write the readings it pulls.' });
// provision.js tokenPrefix: the subject name, lower case, word characters, at most 10.
const PREFIX = SUBJECT.name.toLowerCase().replace(/[\W]/g, '').substring(0, 10);

const token = root => legacyVerifiers.subjectToken(Buffer.from(String(root).trim()), { subjectId: SUBJECT.id, tokenPrefix: PREFIX });

// The import's input with the connector role and subject added (a role or
// subject already listed by the legacy site is kept as it is).
function withSubject (mapped) {
  return { roles: mapped.roles.some(role => role.name === ROLE.name) ? mapped.roles : [...mapped.roles, { name: ROLE.name, permissions: [...ROLE.permissions] }],
    subjects: mapped.subjects.some(subject => subject.id === SUBJECT.id) ? mapped.subjects
      : [...mapped.subjects, { id: SUBJECT.id, name: SUBJECT.name, roles: [...SUBJECT.roles], notes: SUBJECT.notes }] };
}

module.exports = { WRITE_REF, ROLE, SUBJECT, token, withSubject };
