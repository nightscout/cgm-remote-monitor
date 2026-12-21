'use strict';

const withPorts = require('./fixtures/storage-ports');

const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const crypto = require('node:crypto');
const {EventEmitter} = require('node:events');

describe('status bootstrap authentication headers', function () {
  let app, authorization, jwt;
  const subjectToken = 'status-fixture-0123456789abcdef';
  const hash = crypto.createHash('sha1').update('status fixture API secret').digest('hex');

  before(function () {
    const enclave = require('../lib/server/enclave')();
    enclave.setApiKey('status fixture API secret');
    enclave.setJWTKey('status-fixture-jwt-key');
    const env = {name: 'status fixture', version: 'test', enclave, trustProxy: false,
      settings: {authDefaultRoles: '', enable: [], filteredSettings: value => value}};
    const ctx = withPorts({store: {collection: () => ({})}, bus: new EventEmitter(),
      language: {translate: text => text}, runtimeState: 'loaded'});
    authorization = ctx.authorization = require('../lib/authorization')(env, ctx);
    authorization.storage.roles = [{name: 'status-reader', permissions: ['api:status:read']}];
    authorization.storage.subjects = [{name: 'status-fixture', roles: ['status-reader'],
      accessToken: subjectToken, accessTokenDigest: subjectToken, digest: '0123456789abcdef'}];
    jwt = enclave.signJWT({accessToken: subjectToken});
    app = express();
    app.use('/api/v1', require('../lib/api/status')(app, require('../lib/middleware')(env), env, ctx));
  });

  it('authorizes an opaque subject token sent only in headers and returns its JWT', async function () {
    const res = await request(app).get('/api/v1/status.json')
      .set('api-secret', subjectToken).set('Authorization', 'Bearer ' + subjectToken).expect(200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.body.authorized.sub, 'status-fixture');
    assert.ok(res.body.authorized.token);
  });

  it('authorizes a JWT sent only as a bearer token', async function () {
    const res = await request(app).get('/api/v1/status.json').set('Authorization', 'Bearer ' + jwt).expect(200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.body.authorized.sub, 'status-fixture');
  });

  it('retains API-secret header authentication without minting a subject session', async function () {
    const res = await request(app).get('/api/v1/status.json').set('api-secret', hash).expect(200);
    assert.equal(res.body.authorized, null);
  });

  it('retains shared subject-token query compatibility', async function () {
    const res = await request(app).get('/api/v1/status.json').query({token: subjectToken}).expect(200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.body.authorized.sub, 'status-fixture');
  });

  it('retains JWT query compatibility', async function () {
    const res = await request(app).get('/api/v1/status.json').query({token: jwt}).expect(200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.body.authorized.sub, 'status-fixture');
  });

  it('retains API-secret query compatibility', async function () {
    await request(app).get('/api/v1/status.json').query({secret: hash}).expect(200);
  });

  it('prevents caching a refusal for an invalid GET credential', async function () {
    await request(app).get('/api/v1/status.json?token=invalid-fixture-token')
      .expect(401).expect('Cache-Control', 'no-store');
  });

  it('refuses a private status request without credentials', async function () {
    await request(app).get('/api/v1/status.json').expect(401).expect('Cache-Control', 'no-store');
  });
});

describe('v1 status request budget', function () {
  const buses = [];
  afterEach(function () {
    for (const bus of buses.splice(0)) bus.emit('teardown');
  });

  function site (trustProxy, statusRequestLimit) {
    const env = {trustProxy, statusRequestLimit, settings: {enable: [], filteredSettings: value => value}};
    let checks = 0;
    const ctx = {bus: new EventEmitter(), authorization: {
      isPermitted: () => (req, res, next) => {
        checks++;
        if (!req.header('api-secret')) return res.sendStatus(401);
        next();
      },
      extractToken: () => null,
      authorize: () => null
    }};
    buses.push(ctx.bus);
    const app = express();
    app.use('/api/v1', require('../lib/api/status')(app, require('../lib/middleware')(env), env, ctx));
    return {app, checked: () => checks};
  }

  it('counts refusals and different formats before checking permissions again', async function () {
    const {app, checked} = site(false, '2');
    await request(app).get('/api/v1/status.json').expect(401);
    await request(app).get('/api/v1/status.html').set('api-secret', 'fixture').expect(200);
    const res = await request(app).get('/api/v1/status.json').set('api-secret', 'fixture')
      .expect(429).expect('Cache-Control', 'no-store');
    assert.equal(res.body.status, 429);
    assert.ok(Number(res.headers['retry-after']) > 0 && Number(res.headers['retry-after']) <= 60);
    assert.equal(checked(), 2);
  });

  it('separates clients behind a trusted proxy and groups changes to the source port', async function () {
    const {app} = site('1', '1');
    const read = addr => request(app).get('/api/v1/status.json')
      .set('api-secret', 'fixture').set('X-Forwarded-For', addr);
    await read('192.0.2.10:1001').expect(200);
    await read('192.0.2.10:1002').expect(429);
    await read('192.0.2.11:1001').expect(200);
    await read('2001:db8:1234::1').expect(200);
    await read('2001:db8:1234::2').expect(429);
  });

  it('respects direct connections and keeps separate apps independent', async function () {
    const first = site(false, '1');
    const other = site(false, '1');
    const read = (app, ip) => request(app).get('/api/v1/status.json')
      .set('api-secret', 'fixture').set('X-Forwarded-For', ip);
    await read(first.app, '192.0.2.20').expect(200);
    await read(first.app, '192.0.2.21').expect(429);
    await read(other.app, '192.0.2.20').expect(200);
  });

  it('uses the default budget for missing and invalid settings', async function () {
    for (const setting of [undefined, '0', '-1', '1.5', 'invalid']) {
      const {app} = site(false, setting);
      const res = await request(app).get('/api/v1/status.json').set('api-secret', 'fixture').expect(200);
      assert.match(res.headers.ratelimit, /limit=600\b/);
    }
  });
});
