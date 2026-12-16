'use strict';
require('should');

// Runs alarmStorage against a real MongoDB, so the aggregation-pipeline upsert
// and the TTL index are exercised by the database and not by a stand-in.
// Skipped when no connection string is configured.
var uri = process.env.STORAGE_URI || process.env.MONGO_CONNECTION || process.env.MONGO ||
  process.env.MONGODB_URI || process.env.CUSTOMCONNSTR_mongo || process.env.CUSTOMCONNSTR_MONGO;

(uri ? describe : describe.skip)('alarmStorage against MongoDB', function () {
  this.timeout(30000);
  var MIN = 60 * 1000;
  var client, db, storage, collectionName;

  async function read(level, group, direction) {
    const id = JSON.stringify([level, group, direction || null]);
    const rows = await storage.getSnoozes([id]);
    return rows[0] || null;
  }

  before(async function () {
    var MongoClient = require('mongodb').MongoClient;
    client = await MongoClient.connect(uri);
    db = client.db();
    collectionName = 'alarmsnooze_test_' + process.pid + '_' + Date.now();
    var ctx = { store: { collection: function (name) { return db.collection(name); } } };
    storage = require('../lib/storage/alarmStorage')(ctx, { alarmsnooze_collection: collectionName });
  });

  after(async function () {
    if (db) await db.collection(collectionName).drop().catch(function () {});
    if (client) await client.close();
  });

  beforeEach(async function () {
    await db.collection(collectionName).deleteMany({});
  });

  it('clears a ringing peer, survives restart and leaves the opposite direction audible', async function () {
    const {EventEmitter} = require('node:events');
    const create = require('../lib/notifications');
    const env = {settings: require('../lib/settings')()};
    function instance () {
      const ctx = {alarmStorage: storage, levels: require('../lib/levels'), ddata: {}, bus: new EventEmitter()};
      const service = create(env, ctx);
      const events = [];
      ctx.bus.on('notification', n => events.push(n.clear ? 'clear' : n.eventName));
      function run (eventName, level = 2) {
        ctx.ddata.lastUpdated = Date.now();
        service.initRequests();
        service.requestNotify({level, eventName, title: 'test', message: 'test', plugin: {name: 'test'}});
        return service.process();
      }
      return {service, events, run};
    }
    const a = instance();
    const b = instance();
    await Promise.all([a.run('high'), b.run('high')]);
    (await a.service.ackFromClient(2, 'default', MIN, 'high')).should.equal(true);
    await b.run('high');
    await b.run('high');
    b.events.should.eql(['high', 'clear']);
    const cold = instance();
    await cold.run('high', 1);
    await cold.run('low');
    cold.events.should.eql(['low']);
    (await db.collection(collectionName).countDocuments()).should.equal(1);
  });

  it('reads nothing before any ack', async function () {
    var doc = await read(2, 'default');
    (doc === null).should.equal(true);
  });

  it('a first setSnooze inserts the document keyed by level-group', async function () {
    var now = Date.now();
    await storage.setSnooze(2, undefined, now, 60 * MIN);
    var doc = await read(2, 'default');
    doc._id.should.equal('[2,"default",null]');
    doc.level.should.equal(2);
    doc.group.should.equal('default');
    doc.silenceTime.should.equal(60 * MIN);
    doc.lastAckTime.should.equal(now);
    doc.expiresAt.getTime().should.equal(now + 60 * MIN);
  });

  it('stores a group that starts with a dollar sign as plain text', async function () {
    var now = Date.now();
    await storage.setSnooze(2, '$$ROOT', now, 10 * MIN);
    await storage.setSnooze(1, '$field', now, 10 * MIN);
    (await read(2, '$$ROOT')).group.should.equal('$$ROOT');
    (await read(1, '$field')).group.should.equal('$field');
  });

  it('isolates directions and retains the longest concurrent acknowledgement', async function () {
    const now = Date.now();
    await Promise.all([5, 10, 1, 15, 2].map(n => storage.setSnooze(2, 'default', now, n * MIN, 'low')));
    await storage.setSnooze(2, 'default', now, MIN, 'high');
    (await read(2, 'default', 'low')).silenceTime.should.equal(15 * MIN);
    (await read(2, 'default', 'high')).silenceTime.should.equal(MIN);
  });

  it('a shorter snooze does not replace a longer one', async function () {
    await storage.setSnooze(2, 'default', Date.now(), 60 * MIN);
    await storage.setSnooze(2, 'default', Date.now(), 5 * MIN);
    var doc = await read(2, 'default');
    doc.silenceTime.should.equal(60 * MIN);
  });

  it('a longer snooze replaces a shorter one, all three fields together', async function () {
    await storage.setSnooze(2, 'default', Date.now(), 60 * MIN);
    var later = Date.now() + 1000;
    await storage.setSnooze(2, 'default', later, 120 * MIN);
    var doc = await read(2, 'default');
    doc.silenceTime.should.equal(120 * MIN);
    doc.lastAckTime.should.equal(later);
    doc.expiresAt.getTime().should.equal(later + 120 * MIN);
  });

  it('getSnoozes ignores a document that has already expired', async function () {
    var now = Date.now();
    await db.collection(collectionName).insertOne({
      _id: '[1,"old",null]', snoozeVersion: 1, level: 1, group: 'old', lastAckTime: now - 10 * MIN,
      silenceTime: MIN, expiresAt: new Date(now - 9 * MIN)
    });
    var doc = await read(1, 'old');
    (doc === null).should.equal(true);
  });

  it('ensureIndexes creates the TTL index and can run twice', async function () {
    await storage.ensureIndexes();
    await storage.ensureIndexes();
    var indexes = await db.collection(collectionName).indexes();
    var ttl = indexes.filter(function (index) { return index.key.expiresAt === 1; });
    ttl.length.should.equal(1);
    ttl[0].expireAfterSeconds.should.equal(0);
  });
});
