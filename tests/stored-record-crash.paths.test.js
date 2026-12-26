'use strict';

// A record of an unexpected field type, written through each path that
// accepts it or stored by an older release, never stops the server: the
// next data load and plugin pass complete and the server keeps serving. A
// server booted on a database that already holds such records boots and
// keeps serving. API v3 and the socket refuse a non-text treatment eventType,
// as API v1 does. Synthetic values only.

const should = require('should');
const assert = require('assert');
const path = require('path');
const net = require('net');
const childProcess = require('child_process');
const request = require('supertest');
const { MongoClient } = require('mongodb');
const { onlyIn } = require('./fixtures/api3/role');

// SHA-1 of the test fixture's API secret, 'this is my long pass phrase'.
const HASH = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';
const TAG = 'stored-record-' + process.pid;
const PLUGINS = ['careportal', 'api', 'pump', 'openaps', 'loop', 'iob', 'cob', 'basal', 'upbat', 'bwp', 'cage', 'sage',
  'iage', 'bage', 'treatmentnotify', 'xdripjs', 'override', 'errorcodes', 'profile', 'boluscalc'];

// Values whose conversion throws: an object whose conversion methods are
// shadowed, at the top of a field or nested in it.
const unconvertible = () => ({ toString: 1, valueOf: 1 });

const iso = t => new Date(t).toISOString();

const inProcess = onlyIn('single', 'needs the full server chain in the process: the data load, the plugin pass and the socket');

describe('stored records of an unexpected type on every write path', function () {
  const self = this
    , instance = require('./fixtures/api3/instance')
    , authSubject = require('./fixtures/api3/authSubject')
    , io = require('socket.io-client')
    ;

  self.timeout(30000);

  const collection = name => self.instance.ctx.store.collection(self.instance.env[name + '_collection'] || name);

  function v1 (method, url) {
    return request(self.instance.baseUrl)[method]('/api/v1' + url).set('api-secret', HASH);
  }

  function emit (event, data) {
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () { reject(new Error('no reply to ' + event)); }, 5000);
      self.socket.emit(event, data, function (reply) {
        clearTimeout(timer);
        resolve(reply);
      });
    });
  }

  // The next data load and plugin pass, through the server's own listeners
  // (lib/server/bootevent.js). A throw in either would be uncaught.
  function nextLoad () {
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () { reject(new Error('the data load did not complete')); }, 15000);
      self.instance.ctx.bus.once('data-processed', function () { clearTimeout(timer); resolve(); });
      self.instance.ctx.bus.emit('data-received');
    });
  }

  async function keepsServing () {
    await nextLoad();
    await nextLoad();
    const status = await request(self.instance.baseUrl).get('/api/v1/status.json').set('api-secret', HASH);
    status.status.should.equal(200);
    should.exist(self.instance.ctx.sbx);
  }

  before(async function () {
    if (require('./fixtures/api3/role').current() !== 'single') return this.skip();
    self.instance = await instance.create({ useHttps: false, enable: PLUGINS });
    self.instance.app.use('/api/v1', require('../lib/api/')(self.instance.env, self.instance.ctx));
    self.jwt = (await authSubject(self.instance.ctx.authorization.storage, ['all'], self.instance.app)).jwt;
    self.socket = io(self.instance.baseUrl, { transports: ['websocket'], reconnection: false });
    await new Promise((resolve, reject) => {
      self.socket.on('connect', function () {
        self.socket.emit('authorize', { client: 'test', secret: HASH }, function (auth) {
          if (!auth || !auth.write) return reject(new Error('socket not authorized to write: ' + JSON.stringify(auth)));
          resolve();
        });
      });
      self.socket.on('connect_error', reject);
    });
  });

  after(async function () {
    if (self.socket) self.socket.close();
    if (self.instance) {
      for (const name of ['treatments', 'devicestatus', 'profile']) await collection(name).deleteMany({ enteredBy: TAG });
      if (self.instance.server) self.instance.server.close();
    }
  });

  afterEach(async function () {
    if (!self.instance) return;
    for (const name of ['treatments', 'devicestatus', 'profile']) await collection(name).deleteMany({ enteredBy: TAG });
  });

  // One sample of each JSON type. Only text and null are a treatment eventType;
  // every path refuses the others, as API v1 always has.
  const JSON_TYPES = { string: 'Note', null: null, number: 0, boolean: false, object: {}, array: [] };
  const ACCEPTED = ['string', 'null'];
  const refusedTypes = () => Object.keys(JSON_TYPES).filter(type => !ACCEPTED.includes(type));
  // The socket answers dbAdd with the records, each refused one marked;
  // dbUpdate with { result: 'success' } or a refusal.
  const socketStored = reply => Array.isArray(reply) && reply.length > 0 && reply.every(r => r && !r.refused);

  inProcess.it('BF-191: every write path accepts a treatment eventType only as text or null', async function () {
    refusedTypes().should.eql(['number', 'boolean', 'object', 'array']);
    const v3 = (method, url) => request(self.instance.baseUrl)[method]('/api/v3/treatments' + (url || '')).set('Authorization', 'Bearer ' + self.jwt.all);
    const stored = { eventType: 'Note', enteredBy: TAG, created_at: iso(Date.now() - 5000), date: Date.now() - 5000, app: 'test', identifier: TAG + '-note' };
    await collection('treatments').insertOne(stored);

    for (const type of refusedTypes()) {
      const eventType = JSON_TYPES[type];
      const v1res = await v1('post', '/treatments').send({ eventType, enteredBy: TAG, created_at: iso(Date.now()) });
      v1res.status.should.equal(400, 'API v1 ' + type);

      const created = await v3('post').send({ eventType, enteredBy: TAG, date: Date.now(), app: 'test', identifier: TAG + '-' + type });
      created.status.should.equal(400, 'API v3 create ' + type);
      created.body.message.should.containEql('eventType must be');

      const added = await emit('dbAdd', { collection: 'treatments', data: { eventType, enteredBy: TAG, created_at: iso(Date.now()) } });
      socketStored(added).should.equal(false, 'socket dbAdd ' + type + ': ' + JSON.stringify(added));

      const updated = await emit('dbUpdate', { collection: 'treatments', _id: stored._id.toString(), data: { eventType } });
      should(updated && updated.result).not.equal('success', 'socket dbUpdate ' + type);

      const patched = await v3('patch', '/' + stored.identifier).send({ eventType });
      patched.status.should.equal(400, 'API v3 patch ' + type);
    }

    // A dotted update key under the field reaches inside it: refused as well,
    // also where the field is absent and the database would create an object.
    const bare = { enteredBy: TAG, created_at: iso(Date.now() - 5500), date: Date.now() - 5500, app: 'test', identifier: TAG + '-bare' };
    await collection('treatments').insertOne(bare);
    for (const target of [stored, bare]) {
      const dotted = await emit('dbUpdate', { collection: 'treatments', _id: target._id.toString(), data: { ['eventType.' + 'part']: 'Note' } });
      should(dotted && dotted.result).not.equal('success');
      should((await collection('treatments').findOne({ _id: target._id })).eventType).equal(target.eventType);
    }

    // The accepted types stay accepted on every path.
    for (const type of ACCEPTED) {
      socketStored(await emit('dbAdd', { collection: 'treatments', data: { eventType: JSON_TYPES[type], enteredBy: TAG, created_at: iso(Date.now() - 6000) } }))
        .should.equal(true, 'socket dbAdd ' + type);
      const ok = await v3('post').send({ eventType: JSON_TYPES[type], enteredBy: TAG, date: Date.now() - 7000, app: 'test', identifier: TAG + '-ok-' + type });
      [200, 201].should.containEql(ok.status);
    }

    (await collection('treatments').countDocuments({ enteredBy: TAG, eventType: { $exists: true, $not: { $type: ['string', 'null'] } } }))
      .should.equal(0);
    await keepsServing();
  });

  inProcess.it('a plugin pass that throws outside any plugin: the data update still goes out, an admin notice says so, nothing on the display, the next load recovers', async function () {
    const notifications = self.instance.ctx.notifications;
    const real = notifications.process;
    const emitted = [];
    const admin = [];
    const onNotify = n => emitted.push(n);
    const onAdmin = n => admin.push(n);
    self.instance.ctx.bus.on('notification', onNotify);
    self.instance.ctx.bus.on('admin-notify', onAdmin);
    let thrown = 0;
    notifications.process = function failingOnce () {
      if (!thrown++) throw new TypeError('pass failed');
      return real.apply(this, arguments);
    };
    try {
      const saved = console.error;
      console.error = function () {};
      try {
        await nextLoad();
      } finally {
        console.error = saved;
      }
      thrown.should.equal(1);
      // BF-297: no announcement in group "Data status", so no All Clear after it.
      emitted.filter(n => n.isAnnouncement || n.group === 'Data status').map(n => n.title).should.eql([]);
      const notice = admin.find(n => /plugin pass/.test(n.message));
      should.exist(notice);
      notice.message.should.containEql('may be out of date');
      notice.message.should.not.containEql('pass failed');
      await keepsServing();
    } finally {
      notifications.process = real;
      self.instance.ctx.bus.removeListener('notification', onNotify);
      self.instance.ctx.bus.removeListener('admin-notify', onAdmin);
    }
  });

  inProcess.it('records an older release or a direct writer stored: treatments, profile and device status', async function () {
    const now = Date.now();
    await collection('treatments').insertMany([
      { eventType: 5, enteredBy: TAG, created_at: iso(now - 60000) }
      , { eventType: true, enteredBy: TAG, created_at: iso(now - 61000) }
      , { eventType: 'Profile Switch', profile: 7, profileJson: '{bad', duration: 0, enteredBy: TAG, created_at: iso(now - 62000) }
      , { eventType: 'OpenAPS Offline', mode: 'DISABLED_LOOP', duration: { a: 1 }, durationInMilliseconds: 'x', enteredBy: TAG, created_at: iso(now - 63000) }
      , { eventType: 'Temporary Target', targetTop: unconvertible(), duration: 30, enteredBy: TAG, created_at: iso(now - 64000) }
      , { eventType: 'Note', mills: unconvertible(), enteredBy: TAG, created_at: iso(now - 65000) }
    ]);
    await collection('profile').insertOne({ defaultProfile: 'Default', enteredBy: TAG, startDate: iso(now - 1000), created_at: iso(now - 1000)
      , store: { Default: { dia: 3, timezone: 7, units: 'mg/dl', basal: [{ time: 7, value: 1 }], carbratio: [{ time: '00:00', value: 10 }]
        , sens: [{ time: '00:00', value: 50 }], target_low: [{ time: '00:00', value: 100 }], target_high: [{ time: '00:00', value: 120 }] } } });
    await collection('devicestatus').insertMany([
      { device: 5, enteredBy: TAG, created_at: iso(now - 1000), uploader: null, pump: { reservoir: 'x' } }
      , { device: 'openaps://lab', enteredBy: TAG, created_at: iso(now - 2000), openaps: { enacted: { predBGs: 'x', timestamp: iso(now - 2000) } } }
    ]);
    await keepsServing();
  });
});

describe('a server booted on a database that already holds such records', function () {
  this.timeout(60000);
  const prefix = 'stored_record_boot_' + process.pid + '_';
  const names = ['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity'];
  let client, child, output = '';

  function freePort () {
    return new Promise(function (resolve, reject) {
      const server = net.createServer().listen(0, '127.0.0.1', function () {
        const port = server.address().port;
        server.close(() => resolve(port));
      });
      server.on('error', reject);
    });
  }

  async function seed () {
    const env = require('../lib/server/env')();
    client = await MongoClient.connect(env.storageURI);
    const db = client.db();
    const now = Date.now();
    await db.collection(prefix + 'entries').insertMany(Array.from({ length: 12 }, (_, i) =>
      ({ type: 'sgv', sgv: 100 + i, date: now - i * 300000, dateString: iso(now - i * 300000), device: 'lab' })));
    await db.collection(prefix + 'treatments').insertMany([
      { eventType: 5, created_at: iso(now - 60000) }
      , { eventType: 'OpenAPS Offline', mode: 'DISABLED_LOOP', duration: 60, originalDuration: unconvertible(), created_at: iso(now - 61000) }
      , { eventType: 'Note', detail: { _id: unconvertible() }, created_at: iso(now - 62000) }
    ]);
    await db.collection(prefix + 'devicestatus').insertOne({ device: 'openaps://lab', created_at: iso(now - 1000), detail: { amount: unconvertible() } });
    await db.collection(prefix + 'profile').insertOne({ defaultProfile: 'Default', startDate: iso(now - 1000), created_at: iso(now - 1000)
      , store: { Default: { dia: 3, units: 'mg/dl', basal: [{ time: 7, value: 1 }] } } });
    return env.storageURI;
  }

  after(async function () {
    if (child && child.exitCode === null) {
      await new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); });
    }
    if (client) {
      await Promise.all(names.map(name => client.db().collection(prefix + name).drop().catch(function (err) {
        if (err.code !== 26) throw err;
      })));
      await client.close();
    }
  });

  it('boots, completes its first data loads and keeps serving', async function () {
    const storageURI = await seed();
    const port = await freePort();
    const env = Object.assign({}, process.env, {
      CUSTOMCONNSTR_mongo: storageURI, PORT: String(port), HOSTNAME: '127.0.0.1', INSECURE_USE_HTTP: 'true'
      , API_SECRET: 'this is my long pass phrase', ENABLE: PLUGINS.join(' '), NODE_ENV: 'test'
      , MONGO_COLLECTION: prefix + 'entries', ENTRIES_COLLECTION: prefix + 'entries'
    });
    names.slice(1).forEach(name => { env['MONGO_' + name.toUpperCase() + '_COLLECTION'] = prefix + name; });
    child = childProcess.spawn(process.execPath, [path.join(__dirname, '..', 'lib/server/server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const capture = data => { output = (output + data.toString()).slice(-20000); };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);

    const url = 'http://127.0.0.1:' + port;
    const deadline = Date.now() + 30000;
    let left = false;
    while (Date.now() < deadline && !left) {
      if (child.exitCode !== null) throw new Error('server exited ' + child.exitCode + ': ' + output.slice(-3000));
      await new Promise(resolve => setTimeout(resolve, 250));
      left = /Stored record (left out of the data load|field ignored)/.test(output);
    }
    assert(left, 'the first data load reported the fields or records it could not read: ' + output.slice(-3000));
    // Several data loads and plugin passes later, still serving.
    await new Promise(resolve => setTimeout(resolve, 3000));
    assert.strictEqual(child.exitCode, null, output.slice(-3000));
    const status = await request(url).get('/api/v1/status.json').set('api-secret', HASH);
    status.status.should.equal(200);
    const entries = await request(url).get('/api/v1/entries.json?count=3').set('api-secret', HASH);
    entries.status.should.equal(200);
    entries.body.should.have.length(3);
    output.should.not.match(/Cannot convert object to primitive value|is not a function/);
  });
});
