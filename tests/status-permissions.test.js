'use strict';

require('should');

const express = require('express')
  , request = require('supertest')
  , shiroTrie = require('shiro-trie')
  , configureStatus = require('../lib/api3/specific/status')
  ;

describe('API3 status collection permissions', function () {
  async function permissionsFor (grants, strict) {
    const app = express();
    const shiro = shiroTrie.new();
    grants.forEach(function addGrant (grant) { shiro.add(grant); });

    app.set('API3_SECURITY_ENABLE', true);
    if (strict !== undefined) app.set('API3_SETTINGS_STRICT_READ_ENABLED', strict);
    app.set('collections', {
      entries: { colName: 'entries' }
      , treatments: { colName: 'treatments' }
      , settings: { colName: 'settings' }
    });
    app.set('entriesCollection', {
      storage: { version: async function () { return 'test'; } }
    });

    const ctx = {
      authorization: {
        resolve: function (subject, callback) {
          callback(null, { shiros: [shiro] });
        }
      }
    };
    app.use('/api/v3', configureStatus(app, ctx, { trustProxy: false }));

    const res = await request(app).get('/api/v3/status')
      .set('Authorization', 'Bearer fixture-token')
      .expect(200);

    return res.body.result.apiPermissions;
  }

  it('reports scoped grants and omits inaccessible collections', async () => {
    const permissions = await permissionsFor([
      'api:entries:read', 'api:treatments:create', 'api:treatments:read'
    ]);

    permissions.should.eql({ entries: 'r', treatments: 'cr' });
  });

  it('keeps an empty settings string for read-only AAPSClient users by default', async () => {
    const permissions = await permissionsFor(['api:*:read']);

    permissions.should.eql({ entries: 'r', treatments: 'r', settings: '' });
  });

  it('reports single-document settings access in compatibility mode', async () => {
    (await permissionsFor(['api:*:read'], false)).should.eql({ entries: 'r', treatments: 'r', settings: 'r' });
    (await permissionsFor(['api:settings:admin'], false)).should.eql({});
  });

  it('requires an explicit opt-out for legacy reads', async () => {
    (await permissionsFor(['api:settings:read'], '')).should.eql({ settings: '' });
    (await permissionsFor(['api:settings:admin'])).should.eql({ settings: 'r' });
  });

  it('distinguishes manual and paired AAPSClient grants without changing settings writes', async () => {
    const manual = ['*:*:read', 'api:settings:create', 'api:settings:update'];
    const paired = manual.concat('api:settings:admin', 'notifications:*:ack');
    (await permissionsFor(manual, true)).should.eql({ entries: 'r', treatments: 'r', settings: 'cu' });
    (await permissionsFor(paired, true)).should.eql({ entries: 'r', treatments: 'r', settings: 'cru' });
    (await permissionsFor(manual, false)).settings.should.equal('cru');
  });

  it('reports all operations for an administrator', async () => {
    const permissions = await permissionsFor(['*']);

    permissions.should.eql({
      entries: 'crud', treatments: 'crud', settings: 'crud'
    });
  });

  it('reports no collection permissions without grants', async () => {
    const permissions = await permissionsFor([]);

    permissions.should.eql({});
  });
});
