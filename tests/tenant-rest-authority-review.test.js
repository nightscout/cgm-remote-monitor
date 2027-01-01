'use strict';

const assert = require('node:assert/strict');
const { randomBytes, createHash } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const { optInSuite } = require('./support/opt-in');
const baseline = require('./support/postgres-baseline');
const scope = require('../lib/storage/tenant-scope');
const createAuthority = require('../lib/tenant-authorization/postgres');
const createAccess = require('../lib/server/tenant-app/data-access');
// The api's local composition (decision deployment-signing-secret): local
// verifiers and data JWTs signed with per-tenant derived keys.
const material = require('../lib/secrets/legacy-verifiers');
const tokens = require('../lib/tenant-authorization/legacy-data-token');
const createExchange = require('../lib/server/tenant-app/local-exchange');
const signing = require('./fixtures/signing-secret').signing;
const legacyAuthorization = require('../lib/server/tenant-app/legacy-authorization');
const { createTenantApp } = require('../lib/server/tenant-app');
const createResolver = require('../lib/tenant-resolution');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const SUBJECT = 'same-subject';
const hash = value => createHash('sha1').update(value).digest('hex');

optInSuite(process.env.NS_REST_AUTHORITY_REVIEW_TEST === '1', 'NS_REST_AUTHORITY_REVIEW_TEST=1')(
  'Independent REST authority review (disposable PostgreSQL, synthetic crypto provider)', function () {
    this.timeout(30000);
    const root = randomBytes(24).toString('hex');
    const credential = 'viewer-' + hash(hash(root) + SUBJECT).slice(0, 16);
    const effects = [];
    const grants = ['api:entries:read', 'api:entries:create'];
    let lab, admin, authority, appURI, mode, exchange, app;
    let wrongVerifier = false;
    const table = name => 'nightscout.tenant_authorization_' + name;
    const http = (tenant, method, path, token) => {
      let call = request(app)[method](path).set('Host', tenant === A ? 'a.example.test' : 'b.example.test');
      if (token !== undefined) call = call.set('Authorization', 'Bearer ' + token);
      return call;
    };

    before(async function () {
      mode = scope.getTenancyMode();
      scope.setTenancyMode('multi');
      lab = await baseline.open();
      admin = lab.admin;
      console.log('authority review PostgreSQL version:', (await admin.query('SHOW server_version')).rows[0].server_version);
      appURI = await lab.login('api');
      for (const tenant of [A, B]) {
        await admin.query(`INSERT INTO ${table('config')} VALUES ($1, ARRAY['denied'])`, [tenant]);
        await admin.query(`INSERT INTO ${table('subjects')} (tenant_id, subject_id, display_name) VALUES ($1,$2,$3)`,
          [tenant, SUBJECT, 'Exact ' + tenant]);
        await admin.query(`INSERT INTO ${table('roles')} VALUES ($1,'viewer',$2)`, [tenant, grants]);
        await admin.query(`INSERT INTO ${table('subject_roles')} VALUES ($1,$2,'viewer')`, [tenant, SUBJECT]);
      }
      authority = await createAuthority({ connectionString: appURI });
      // Deliberately share the synthetic root and overlapping subject ids;
      // per-tenant derived data keys (D14) and the tenant claim both bind a JWT.
      const prepared = material.prepare(Buffer.from(root), [{ subjectId: SUBJECT, tokenPrefix: 'viewer' }]);
      const row = tenant => ({ kid: signing.key(tenant, 'data', 1).kid, publicKey: signing.key(tenant, 'data', 1).spki });
      const codec = tokens.create({ issuer: 'review-data', audience: 'review-api' });
      const secrets = material.create({ verifyToken: codec.verify, read: async tenant => ({ rootVerifiers: prepared.rootVerifiers, rootVersion: 1,
        keys: [{ ...row(tenant), active: true }], subjects: prepared.subjects.map(subject => ({ ...subject, credentialVersion: 1 })) }) });
      const verifierContext = async tenant => ({ tenant: wrongVerifier ? B : tenant, principal: 'verifier', consumer: 'api' });
      exchange = createExchange({ credentials: secrets, authority, verifierContext, codec, signing,
        store: { signingKey: async tenant => row(tenant) }, audit: async () => {} });
      const dataAccess = createAccess({ secrets, authority, verifierContext, legacyCollections: ['entries'] });
      const router = express.Router();
      const auth = legacyAuthorization();
      router.use(express.json());
      router.use(auth.isPermitted('api:entries:read'));
      router.get('/entries', (req, res) => {
        effects.push({ tenant: scope.currentTenant(), method: 'read' });
        res.json({ tenant: req.tenantContext.tenant });
      });
      router.post('/entries', auth.isPermitted('api:entries:create'), (req, res) => {
        effects.push({ tenant: scope.currentTenant(), method: 'write', body: req.body });
        res.json({ tenant: req.tenantContext.tenant });
      });
      const unused = async () => { throw new Error('management must remain unreachable'); };
      app = createTenantApp({
        resolver: createResolver({ aliases: [{ host: 'a.example.test', tenant: A }, { host: 'b.example.test', tenant: B }] }),
        dataAccess, exchange, legacyRouter: router, dataRouter: express.Router(),
        verifyCredential: async () => null, authorizeRequest: async () => false,
        tenantSettings: { read: unused, replace: unused, rollback: unused },
        subjectPolicy: { read: unused, replace: unused }
      });
    });

    beforeEach(async function () {
      effects.length = 0;
      wrongVerifier = false;
      await admin.query(`UPDATE ${table('roles')} SET permissions=$1`, [grants]);
    });
    after(async function () {
      try { if (authority) await authority.close(); if (lab) await lab.close(); }
      finally { if (mode !== undefined) scope.setTenancyMode(mode); }
    });

    it('binds a verified JWT to its host tenant with a shared root and overlapping subject identifiers', async function () {
      const issuedA = await exchange({ tenant: A, credential });
      const issuedB = await exchange({ tenant: B, credential });
      await http(A, 'get', '/api/v1/entries', issuedA.token).expect(200);
      await http(B, 'get', '/api/v1/entries', issuedA.token).expect(401);
      await http(B, 'get', '/api/v2/entries', issuedB.token).expect(200);
      assert.deepEqual(effects.map(effect => effect.tenant), [A, B]);
    });

    it('rechecks committed current grants on the same JWT and never reaches denied write effects', async function () {
      const issued = await exchange({ tenant: A, credential });
      await http(A, 'post', '/api/v1/entries', issued.token).send({ sgv: 101 }).expect(200);
      await admin.query(`UPDATE ${table('roles')} SET permissions=ARRAY['api:entries:read'] WHERE tenant_id=$1`, [A]);
      await http(A, 'post', '/api/v1/entries', issued.token).send({ sgv: 102 }).expect(401);
      await http(A, 'get', '/api/v1/entries', issued.token).expect(200);
      await admin.query(`UPDATE ${table('roles')} SET permissions=ARRAY[]::text[] WHERE tenant_id=$1`, [A]);
      await http(A, 'get', '/api/v1/entries', issued.token).expect(401);
      assert.deepEqual(effects.map(effect => effect.method), ['write', 'read']);
    });

    it('refuses unavailable current authority without data-handler side effects or SQL detail', async function () {
      const issued = await exchange({ tenant: A, credential });
      await admin.query(`REVOKE SELECT ON ${table('roles')} FROM nightscout_api`);
      try {
        const response = await http(A, 'get', '/api/v1/entries', issued.token).expect(503);
        assert.deepEqual(response.body, { error: 'AUTHORITY_UNAVAILABLE' });
        assert.equal(effects.length, 0);
      } finally { await admin.query(`GRANT SELECT ON ${table('roles')} TO nightscout_api`); }
      await http(A, 'get', '/api/v1/entries', issued.token).expect(200);
    });

    it('retains root-secret precedence while refusing an invalid presented credential and verifier crosswire', async function () {
      await http(A, 'get', '/api/v1/entries', 'invalid').expect(401);
      await http(A, 'get', '/api/v1/entries', 'invalid').set('api-secret', hash(root)).expect(200);
      wrongVerifier = true;
      await http(A, 'get', '/api/v1/entries', 'invalid').set('api-secret', hash(root)).expect(503);
      assert.equal(effects.length, 1);
    });
  });
