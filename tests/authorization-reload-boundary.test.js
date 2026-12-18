'use strict';

const withPorts = require('./fixtures/storage-ports');

const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {MongoClient} = require('mongodb');

describe('Complete authorization reload boundary', function () {
  this.timeout(15000);
  const prefix = 'owned_auth_reload_' + randomUUID().replaceAll('-', '') + '_';
  let client, roles, subjects, storage;
  const commands = [];
  before(async function () {
    client = new MongoClient(process.env.CUSTOMCONNSTR_mongo || 'mongodb://127.0.0.1:27017/test', {monitorCommands:true});
    await client.connect();
    const db = client.db();
    roles = db.collection(prefix + 'roles');
    subjects = db.collection(prefix + 'subjects');
    client.on('commandStarted', event => {
      if (event.commandName === 'find' && event.command.find.startsWith(prefix)) commands.push(event.command);
    });
    storage = require('../lib/authorization/storage')({authentication_collections_prefix:prefix,
      enclave:{isApiKeySet:() => false}}, withPorts({store:db, settings:{}, moment:require('moment'), language:{translate:v => v}}));
    await roles.insertMany([{name:'zulu', permissions:['api:entries:read']}, {name:'alpha', permissions:['api:profile:read']}]);
    await subjects.insertMany([{name:'second', roles:['zulu']}, {name:'first', roles:['alpha']}]);
  });
  after(async function () {
    try {
      if (roles) await roles.drop();
      if (subjects) await subjects.drop();
    } finally {if (client) await client.close();}
  });

  it('rejects filter options before I/O with promise and callback error contracts', async function () {
    for (let cycle = 0; cycle < 2; cycle++) {
      for (const method of ['listRoles', 'listSubjects']) {
        const before = commands.length;
        await assert.rejects(storage[method]({find:{name:'alpha'}}), /do not accept filters/);
        let calls = 0;
        await new Promise((resolve, reject) => {
          storage[method]({find:{$where:'true'}}, error => {
            calls++;
            try {assert(error instanceof TypeError); resolve();} catch (err) {reject(err);}
          });
        });
        assert.equal(calls, 1);
        assert.equal(commands.length, before);
      }
    }
  });

  it('treats a non-string access token as no subject instead of throwing', async function () {
    await new Promise((resolve, reject) => storage.reload(error => error ? reject(error) : resolve()));
    for (const value of [{a:'x'}, ['x', {a:'x'}], [['x']], 42]) {
      assert.equal(storage.findSubject(value), null);
      assert.equal(storage.doesAccessTokenExist(value), false);
    }
  });

  it('matches a valid token only as a string, never inside an array', async function () {
    const crypto = require('node:crypto');
    const enclave = {isApiKeySet:() => true,
      getSubjectHash:id => crypto.createHash('sha1').update('synthetic-' + id).digest('hex')};
    const keyed = require('../lib/authorization/storage')({authentication_collections_prefix:prefix, enclave},
      withPorts({store:client.db(), settings:{}, moment:require('moment'), language:{translate:v => v}}));
    await new Promise((resolve, reject) => keyed.reload(error => error ? reject(error) : resolve()));
    const first = keyed.subjects.find(s => s.name === 'first');
    assert.equal(keyed.findSubject(first.accessToken).name, 'first');
    // A credential must be one string, even when an array holds a valid token (nightscout#9013).
    assert.equal(keyed.findSubject(['not-a-valid-token-at-all', first.accessToken]), null);
    assert.equal(keyed.findSubject([[first.accessToken]]), null);
    assert.equal(keyed.findSubject({token:first.accessToken}), null);
  });

  it('reloads complete sorted role/subject snapshots and changed grants twice', async function () {
    for (let cycle = 0; cycle < 2; cycle++) {
      const permission = cycle ? 'api:treatments:read' : 'api:entries:read';
      await roles.updateOne({name:'zulu'}, {$set:{permissions:[permission]}});
      await subjects.updateOne({name:'second'}, {$set:{roles:cycle ? ['alpha'] : ['zulu']}});
      const before = commands.length;
      await new Promise((resolve, reject) => storage.reload(error => error ? reject(error) : resolve()));
      assert.deepEqual(storage.subjects.map(s => s.name), ['first', 'second']);
      assert.deepEqual(storage.subjects[1].roles, cycle ? ['alpha'] : ['zulu']);
      assert.deepEqual(storage.roles.find(r => r.name === 'zulu').permissions, [permission]);
      assert(storage.roles.some(r => r.name === 'alpha'));
      for (const role of storage.defaultRoles) assert(storage.roles.some(r => r.name === role.name));
      const reads = commands.slice(before);
      assert.equal(reads.length, 2);
      for (const command of reads) {
        assert.deepEqual(command.filter, {});
        assert.deepEqual(command.sort instanceof Map ? Object.fromEntries(command.sort) : command.sort, {name:1});
      }
    }
  });
  it('does not stop authorization reload on an unaddressable stored subject', async function () {
    const doc = {_id: {toString: 'not callable'}, name: 'malformed', roles: ['admin']};
    await subjects.insertOne(doc);
    try {
      await new Promise((resolve, reject) => storage.reload(error => error ? reject(error) : resolve()));
      assert(!storage.subjects.some(subject => subject.name === 'malformed'));
      assert(await subjects.findOne({name: 'malformed'}), 'diagnosis must not delete the stored record');
      assert(storage.subjects.some(subject => subject.name === 'first'));
    } finally { await subjects.deleteOne({name: 'malformed'}); }
  });

});
