'use strict';

const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {MongoClient, ObjectId} = require('mongodb');
const {recover, journalName} = require('../scripts/treatment-history');

describe('Offline treatment history recovery', function () {
  this.timeout(30000);
  const name = 'test_history_' + new ObjectId().toHexString();
  const names = {treatments: name};
  const since = Date.now() - 60000;
  const flags = ['--offline', '--backup-confirmed'];
  let client, db, col, journal, uri;

  before(async function () {
    uri = require('../lib/server/env')().storageURI;
    client = await MongoClient.connect(uri);
    db = client.db();
    col = db.collection(name);
    journal = db.collection(journalName);
    await col.createIndex({srvModified: 1});
  });
  afterEach(async function () {
    delete col.bulkWrite;
    await col.deleteMany({});
    await journal.deleteOne({_id: name});
  });
  after(async function () {
    try { if (col) await col.drop(); }
    finally { if (client) await client.close(); }
  });

  async function seed(count, stamp) {
    await col.insertMany(Array.from({length: count}, (_, i) => ({
      identifier: 'private-' + stamp + '-' + i, notes: 'private-note',
      eventType: 'Meal Bolus', insulin: 1, carbs: 25, date: since - i,
      created_at: new Date(since - i).toISOString(), isValid: i !== 1, readOnly: i === 2,
      srvCreated: since - 100, srvModified: stamp
    })));
  }
  function cli(...args) {
    const result = spawnSync(process.execPath, ['scripts/treatment-history.js', ...args], {
      encoding: 'utf8', timeout: 15000,
      env: {CUSTOMCONNSTR_mongo: uri, CUSTOMCONNSTR_mongo_treatments_collection: name}
    });
    assert.ifError(result.error);
    assert(!result.stdout.includes('private-') && !result.stderr.includes('private-'));
    assert(!result.stdout.includes(uri) && !result.stderr.includes(uri));
    return result;
  }
  const rows = () => col.find().sort({_id: 1}).toArray();
  const withoutClock = doc => ({...doc, srvModified: 0});

  it('defaults to an aggregate scan, requires both safeguards, and reissues only complete oversized groups', async function () {
    await seed(500, since);
    await seed(501, since + 1);
    await seed(1001, since + 2);
    const latest = Date.now() + 30000;
    await seed(1, latest);
    const before = await rows();
    const scan = cli();
    assert.equal(scan.status, 0, scan.stderr);
    assert.deepEqual(JSON.parse(scan.stdout), {
      scanned: 2003, largestGroup: 1001, groupsOver500: 2, affected: 1502, pending: false
    });
    assert(!scan.stdout.includes(String(since)) && !scan.stdout.includes(String(before[0]._id)));
    for (const args of [['--apply'], ['--apply', '--offline'], ['--apply', '--backup-confirmed'], ['--typo']]) {
      assert.notEqual(cli(...args).status, 0);
    }
    assert.deepEqual(await rows(), before);
    assert.equal(await journal.findOne({_id: name}), null);
    const result = cli('--apply', ...flags);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).reissued, 1502);
    const after = await rows();
    assert.deepEqual(after.map(withoutClock), before.map(withoutClock));
    assert.deepEqual(after.filter(d => d.srvModified <= latest), before.filter(d => [since, latest].includes(d.srvModified)));
    assert.equal(new Set(after.filter(d => d.srvModified > latest).map(d => d.srvModified)).size, 1502);
    assert.equal(JSON.parse(cli('--apply', ...flags).stdout).reissued, 0);
    assert.deepEqual(await rows(), after);
  });

  it('warns privately on an incomplete AAPS page and serves all IDs after offline recovery', async function () {
    const instance = require('./fixtures/api3/instance');
    const start = () => instance.create({useHttps: false, disableSecurity: true, treatmentsCollection: name});
    const notices = [];
    const open = async () => {
      const server = await start();
      server.ctx.bus.on('admin-notify', msg => {
        if (msg.title === 'Incomplete treatment history') notices.push(msg);
      });
      return server;
    };
    const stop = server => {
      server.server.close();
      server.ctx.bus.teardown();
    };
    const history = (server, cursor, limit) => require('supertest')(server.app)
      .get('/api/v3/treatments/history/' + cursor + '?limit=' + limit).expect(200);

    await seed(501, since);
    const before = await rows();
    let server = await open();
    try {
      await history(server, since - 1, 1);
      assert.equal(notices.length, 0);
      const partial = await history(server, since - 1, 500);
      assert.equal(partial.body.result.length, 500);
      assert.equal(partial.headers['nightscout-history-incomplete'], 'true');
      assert.equal(notices.length, 1);
      assert.equal(notices[0].persistent, true);
      assert(!JSON.stringify(notices).includes('private-'));
      assert(!JSON.stringify(notices).includes(String(since)));
      assert.equal((await history(server, since, 500)).body.result.length, 0);
      assert.deepEqual(await rows(), before);
    } finally { stop(server); }

    const result = cli('--apply', ...flags);
    assert.equal(result.status, 0, result.stderr);
    server = await open();
    try {
      let cursor = since;
      const ids = [];
      for (const size of [500, 1, 0]) {
        const res = await history(server, cursor, 500);
        assert.equal(res.body.result.length, size);
        assert.equal(res.headers['nightscout-history-incomplete'], undefined);
        if (!size) break;
        ids.push(...res.body.result.map(row => row.identifier));
        const next = Number(/^W\/"(\d+)"$/.exec(res.headers.etag)[1]);
        assert(next > cursor);
        cursor = next;
      }
      assert.deepEqual(ids.sort(), before.map(row => row.identifier).sort());
      assert.equal(notices.length, 1);
    } finally { stop(server); }
  });

  it('refuses to issue timestamps beyond the server clock tolerance', async function () {
    await seed(501, Date.now() + 2 * 86400000);
    const before = await rows();
    assert.notEqual(cli('--apply', ...flags).status, 0);
    assert.deepEqual(await rows(), before);
    assert.equal(await journal.findOne({_id: name}), null);
  });

  it('resumes the original plan when interruption leaves fewer than 501 rows at the old time', async function () {
    await seed(501, since);
    const real = col.bulkWrite.bind(col);
    col.bulkWrite = async ops => {
      await real(ops.slice(0, 30));
      throw new Error('interrupted');
    };
    await assert.rejects(recover(db, names, 'apply', col), /interrupted/);
    const changed = await col.find({srvModified: {$gt: since}}).toArray();
    assert.equal(changed.length, 30);
    assert.equal(JSON.parse(cli().stdout).pending, true);
    assert.notEqual(cli('--apply', ...flags).status, 0);
    const result = cli('--resume', ...flags);
    assert.equal(result.status, 0, result.stderr);
    assert.equal((await col.distinct('srvModified')).length, 501);
    assert.equal(await col.countDocuments({srvModified: since}), 0);
    for (const doc of changed) assert.deepEqual(await col.findOne({_id: doc._id}), doc);
    assert.equal(await journal.findOne({_id: name}), null);
  });

  it('refuses a changed target on resume and preserves the pending plan', async function () {
    await seed(501, since);
    col.bulkWrite = async () => { throw new Error('interrupted'); };
    await assert.rejects(recover(db, names, 'apply', col), /interrupted/);
    await col.updateOne({}, {$set: {srvModified: since - 1}});
    const changed = await rows();
    assert.notEqual(cli('--resume', ...flags).status, 0);
    assert.deepEqual(await rows(), changed);
    assert(await journal.findOne({_id: name}));
  });
});
