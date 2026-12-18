'use strict';
require('should');

// Runs alarmStorage against a real MongoDB, so the aggregation-pipeline upsert
// and the TTL index are exercised by the database and not by a stand-in.
// Skipped when no connection string is configured.
const {snoozeWrite, MAX_SNOOZE_MS} = require('../lib/shared-snoozes');
const safety = require('./lib/production-safety');

describe('alarmStorage against MongoDB', function mongoStorage () {
  this.timeout(30000);
  var MIN = 60 * 1000;
  var client, db, storage, collectionName;

  function store (level, group, lastAckTime, silenceTime, direction) {
    return storage.setSnooze(snoozeWrite({level, group, lastAckTime, silenceTime}, direction, MAX_SNOOZE_MS));
  }

  async function read (level, group, direction) {
    const id = JSON.stringify([level, group, direction || null]);
    const rows = await storage.getSnoozes([id]);
    return rows[0] || null;
  }

  before(async function connect () {
    var MongoClient = require('mongodb').MongoClient;
    const env = require('../lib/server/env')();
    if (!env.storageURI) return this.skip();
    safety.preflightCheck();
    client = await MongoClient.connect(env.storageURI);
    const database = client.db();
    // No entry-count check here: this file writes only its own uniquely named
    // collection and drops it; the tier's first file checks the shared database
    // once. Mid-suite, the check refused whenever a file shuffled ahead of it
    // left more than 100 entries.
    db = database;
    collectionName = 'alarmsnooze_test_' + process.pid + '_' + Date.now();
    var ctx = { store: { collection: function collection (name) { return db.collection(name); } } };
    storage = require('../lib/storage/alarmStorage')(ctx, { alarmsnooze_collection: collectionName });
  });

  after(async function disconnect () {
    if (db) await db.collection(collectionName).drop().catch(function ignoreMissing () {});
    if (client) await client.close();
  });

  beforeEach(async function resetCollection () {
    await db.collection(collectionName).deleteMany({});
  });

  it('clears a ringing peer, survives restart and leaves the opposite direction audible', async function lifecycle () {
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

  it('replaces a longer snooze rejected after a site lowers its limit', async function loweredLimit () {
    const {EventEmitter} = require('node:events');
    const env = {settings: {snoozeMinsForAlarmEvent: () => [15, 30]}};
    const ctx = {bus: new EventEmitter(), levels: require('../lib/levels'), ddata: {lastUpdated: Date.now()}, alarmStorage: storage};
    const service = require('../lib/notifications')(env, ctx);
    await store(2, 'default', Date.now(), 120 * MIN, 'high');
    service.requestNotify({level: 2, eventName: 'high', title: 'test', message: 'test', plugin: {name: 'test'}});
    await service.process();
    (await service.ackFromClient(2, 'default', 15 * MIN, 'high')).should.equal(true);
    (await read(2, 'default', 'high')).silenceTime.should.equal(15 * MIN);
  });

  it('replaces corrupt rows atomically even when their reported expiry is later', async function repair () {
    const now = Date.now();
    const row = snoozeWrite({level: 2, lastAckTime: now, silenceTime: 30 * MIN}, 'low', MAX_SNOOZE_MS).record;
    for (const invalid of [
      {silenceTime: 'malformed'}
      , {silenceTime: require('mongodb').Decimal128.fromString(String(30 * MIN))}
      , {lastAckTime: now + 61000, expiresAt: new Date(now + 61000 + 30 * MIN)}
      , {lastAckTime: now - 1000}
      , {direction: 'high'}
      , {snoozeVersion: 0}
      , {expiresAt: 'invalid date'}
    ]) {
      await db.collection(collectionName).replaceOne({_id: row._id}, {...row, ...invalid}, {upsert: true});
      await store(2, 'default', now, MIN, 'low');
      (await read(2, 'default', 'low')).silenceTime.should.equal(MIN);
    }
  });

  it('reads nothing before any ack', async function empty () {
    var doc = await read(2, 'default');
    (doc === null).should.equal(true);
  });

  it('a first setSnooze inserts the document keyed by level-group', async function insert () {
    var now = Date.now();
    await store(2, undefined, now, 60 * MIN);
    var doc = await read(2, 'default');
    doc._id.should.equal('[2,"default",null]');
    doc.level.should.equal(2);
    doc.group.should.equal('default');
    doc.silenceTime.should.equal(60 * MIN);
    doc.lastAckTime.should.equal(now);
    doc.expiresAt.getTime().should.equal(now + 60 * MIN);
  });

  it('stores a group that starts with a dollar sign as plain text', async function literalGroups () {
    var now = Date.now();
    await store(2, '$$ROOT', now, 10 * MIN);
    await store(1, '$field', now, 10 * MIN);
    (await read(2, '$$ROOT')).group.should.equal('$$ROOT');
    (await read(1, '$field')).group.should.equal('$field');
  });

  it('isolates directions and retains the longest concurrent acknowledgement', async function concurrent () {
    const now = Date.now();
    await Promise.all([5, 10, 1, 15, 2].map(n => store(2, 'default', now, n * MIN, 'low')));
    await store(2, 'default', now, MIN, 'high');
    (await read(2, 'default', 'low')).silenceTime.should.equal(15 * MIN);
    (await read(2, 'default', 'high')).silenceTime.should.equal(MIN);
  });

  it('a shorter snooze does not replace a longer one', async function shorter () {
    await store(2, 'default', Date.now(), 60 * MIN);
    await store(2, 'default', Date.now(), 5 * MIN);
    var doc = await read(2, 'default');
    doc.silenceTime.should.equal(60 * MIN);
  });

  it('a longer snooze replaces a shorter one, all three fields together', async function longer () {
    await store(2, 'default', Date.now(), 60 * MIN);
    var later = Date.now() + 1000;
    await store(2, 'default', later, 120 * MIN);
    var doc = await read(2, 'default');
    doc.silenceTime.should.equal(120 * MIN);
    doc.lastAckTime.should.equal(later);
    doc.expiresAt.getTime().should.equal(later + 120 * MIN);
  });

  it('getSnoozes ignores a document that has already expired', async function expired () {
    var now = Date.now();
    await db.collection(collectionName).insertOne({
      _id: '[1,"old",null]', snoozeVersion: 1, level: 1, group: 'old', lastAckTime: now - 10 * MIN
      , silenceTime: MIN, expiresAt: new Date(now - 9 * MIN)
    });
    var doc = await read(1, 'old');
    (doc === null).should.equal(true);
  });

  it('ensureIndexes creates the TTL index and can run twice', async function ttl () {
    await storage.ensureIndexes();
    await storage.ensureIndexes();
    var indexes = await db.collection(collectionName).indexes();
    var ttl = indexes.filter(function expiryIndex (index) { return index.key.expiresAt === 1; });
    ttl.length.should.equal(1);
    ttl[0].expireAfterSeconds.should.equal(0);
  });
});
