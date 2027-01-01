/* eslint require-atomic-updates: 0 */
'use strict';

const should = require('should');

describe('API3 settings read permission (API3_SETTINGS_STRICT_READ_ENABLED)', function () {
  const self = this
    , FLAG = 'API3_SETTINGS_STRICT_READ_ENABLED'
    , instance = require('./fixtures/api3/instance')
    , authSubject = require('./fixtures/api3/authSubject')
    , utils = require('./fixtures/api3/utils')
    , apiConst = require('../lib/api3/const.json')
    ;

  self.timeout(20000);

  const settingsDoc = {
    identifier: 'test-settings-read-scope',
    date: Date.now(),
    utcOffset: 0,
    app: 'test',
    value: { tested: true }
  };

  const devicestatusDoc = {
    identifier: 'test-settings-read-scope-ds',
    date: Date.now(),
    utcOffset: 0,
    app: 'test',
    device: 'test settings read scope'
  };

  // Tokens: read = api:*:read, readable = *:*:read, admin = api:*:admin, all = api:*:*,
  // denied = no permission at all.
  const TOKENS = ['read', 'readable', 'admin', 'all', 'denied'];

  async function probe (jwt) {
    const settings = await self.instance.get(`/api/v3/settings/${settingsDoc.identifier}`, jwt);
    const devicestatus = await self.instance.get(`/api/v3/devicestatus/${devicestatusDoc.identifier}`, jwt);
    const status = await self.instance.get('/api/v3/status', jwt).expect(200);
    const grants = status.body.result.apiPermissions;
    ((grants.settings || '').includes('r')).should.equal(settings.status === 200);
    ((grants.devicestatus || '').includes('r')).should.equal(devicestatus.status === 200);
    return {
      settings: { status: settings.status, body: settings.text },
      devicestatus: { status: devicestatus.status, body: devicestatus.text }
    };
  }

  async function probeAll () {
    const result = {};
    for (const token of TOKENS) {
      result[token] = await probe(self.jwt[token]);
    }
    return result;
  }

  function setFlag (value) {
    if (value === undefined) {
      self.instance.ctx.apiApp.set(FLAG, apiConst[FLAG]);
    } else {
      self.instance.ctx.apiApp.set(FLAG, value);
    }
  }

  before(async () => {
    self.instance = await instance.create({});
    const auth = await authSubject(self.instance.ctx.authorization.storage
      , TOKENS, self.instance.app);
    self.jwt = auth.jwt;

    await self.instance.post('/api/v3/settings', self.jwt.all).send(settingsDoc).expect(201);
    await self.instance.post('/api/v3/devicestatus', self.jwt.all).send(devicestatusDoc).expect(201);
  });

  after(async () => {
    setFlag(undefined);
    await utils.storageClear(self.instance.ctx);
    self.instance.ctx.bus.teardown();
  });

  it('requires settings admin by default', () => {
    apiConst[FLAG].should.equal(true);
    self.instance.ctx.apiApp.get(FLAG).should.equal(true);
  });

  it('off: read by identifier needs only read permission', async () => {
    setFlag(false);
    const off = await probeAll();
    setFlag(undefined);

    off.read.settings.status.should.equal(200);
    off.readable.settings.status.should.equal(200);
    off.all.settings.status.should.equal(200);
    off.admin.settings.status.should.equal(403);
    off.denied.settings.status.should.equal(403);
    JSON.parse(off.read.settings.body).result.value.should.eql(settingsDoc.value);
  });

  it('default and explicit strict mode agree on the status and content of each read', async () => {
    const unset = await probeAll();
    setFlag(true);
    const on = await probeAll();
    setFlag(undefined);
    on.should.eql(unset);

    on.read.settings.status.should.equal(404);
    JSON.parse(on.read.settings.body).should.eql({ status: 404 });
    on.readable.settings.status.should.equal(404);
    on.denied.settings.status.should.equal(403);
    on.all.settings.status.should.equal(200);
    on.admin.settings.status.should.equal(200);
    JSON.parse(on.admin.settings.body).result.value.should.eql(settingsDoc.value);
  });

  it('hides settings from ordinary readers just like a missing document', async () => {
    const url = '/api/v3/settings/' + settingsDoc.identifier;
    const missing = await self.instance.get(url + '-absent', self.jwt.admin).expect(404);
    for (const path of [url, url + '-absent', url + '?fields=value']) {
      const hidden = await self.instance.get(path, self.jwt.readable)
        .set('If-Modified-Since', new Date().toUTCString()).expect(404);
      hidden.text.should.equal(missing.text);
      should.not.exist(hidden.headers['last-modified']);
    }
    await self.instance.get(url).expect(401);
    await self.instance.get(url, self.jwt.denied).expect(403);
    const status = await self.instance.get('/api/v3/status', self.jwt.readable).expect(200);
    status.body.result.apiPermissions.settings.should.equal('');
  });

  it('on: the other collections are not affected', async () => {
    setFlag(false);
    const off = await probeAll();
    setFlag(true);
    const on = await probeAll();
    setFlag(undefined);

    for (const token of TOKENS) {
      on[token].devicestatus.should.eql(off[token].devicestatus);
    }
    on.read.devicestatus.status.should.equal(200);
  });

  it('search and history ask for admin either way', async () => {
    const history = '/api/v3/settings/history/' + (settingsDoc.date - 60000);
    for (const value of [false, true]) {
      setFlag(value);
      await self.instance.get('/api/v3/settings', self.jwt.read).expect(403);
      await self.instance.get(history, self.jwt.read).expect(403);
      await self.instance.get('/api/v3/settings', self.jwt.admin).expect(200);
      await self.instance.get(history, self.jwt.admin).expect(200);
    }
    setFlag(undefined);
  });
});


describe('API3 settings read permission, set from the environment', function () {
  const self = this
    , FLAG = 'API3_SETTINGS_STRICT_READ_ENABLED'
    , instance = require('./fixtures/api3/instance')
    , authSubject = require('./fixtures/api3/authSubject')
    , utils = require('./fixtures/api3/utils')
    ;

  self.timeout(20000);

  before(async () => {
    const previous = process.env[FLAG];
    process.env[FLAG] = 'off';
    try {
      self.instance = await instance.create({});
    } finally {
      if (previous === undefined) delete process.env[FLAG];
      else process.env[FLAG] = previous;
    }
    const auth = await authSubject(self.instance.ctx.authorization.storage
      , ['read', 'all'], self.instance.app);
    self.jwt = auth.jwt;
    await self.instance.post('/api/v3/settings', self.jwt.all)
      .send({ identifier: 'test-settings-read-scope-env', date: Date.now(), utcOffset: 0, app: 'test' })
      .expect(201);
  });

  after(async () => {
    await utils.storageClear(self.instance.ctx);
    self.instance.ctx.bus.teardown();
  });

  it('honours an explicit "off" for both the read and status', async () => {
    self.instance.ctx.apiApp.get(FLAG).should.equal(false);
    const status = await self.instance.get('/api/v3/status', self.jwt.read).expect(200);
    status.body.result.apiPermissions.settings.should.equal('r');
    await self.instance.get('/api/v3/settings/test-settings-read-scope-env', self.jwt.read).expect(200);
    await self.instance.get('/api/v3/settings/test-settings-read-scope-env', self.jwt.all).expect(200);
  });
});
