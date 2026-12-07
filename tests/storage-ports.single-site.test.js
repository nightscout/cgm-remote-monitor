'use strict';

// The single site's storage ports (lib/storage/ports.js): a booted single-site
// context always has ctx.storagePorts, and it resolves every collection and
// source the API v1, API v3 and socket paths ask for, each as a whole port.

const assert = require('node:assert/strict');
const language = require('../lib/language')();

const PAIRS = [
  ...['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity'].flatMap(logical => [[logical, 'v1/internal'], [logical, 'socket']]),
  ...['entries', 'treatments', 'devicestatus', 'profile', 'food', 'settings'].map(logical => [logical, 'v3'])
];
const RULES = ['idForm', 'socketId', 'entryKey', 'prepareEntry', 'v3EntriesMatch', 'socketEntryInsert', 'clientIds', 'statusWriteFailure'];

describe('storage ports: single site', function () {
  this.timeout(15000);
  let ctx;

  before(function (done) {
    process.env.API_SECRET = 'this is my long pass phrase';
    const env = require('../lib/server/env')();
    require('../lib/server/bootevent')(env, language).boot(function booted (booted) { ctx = booted; done(); });
  });

  it('a booted context has storage ports and the backend rules', function () {
    assert.equal(typeof ctx.storagePorts.resolve, 'function');
    for (const rule of RULES) assert.equal(typeof ctx.storagePorts.rules[rule], 'function', rule);
    for (const part of ['plan', 'reply', 'finalize']) assert.equal(typeof ctx.storagePorts.rules.serverDates[part], 'function', part);
    assert.equal(ctx.storagePorts.rules.canonicalDevicestatusCreatedAt, false);
    // What the v1 modules and routes do with a failed write: today's single-site behaviour.
    assert.equal(ctx.storagePorts.rules.activityDeleteFailureIsAnswered, false);
    assert.equal(ctx.storagePorts.rules.failedWriteIsAnnounced, true);
    assert.equal(ctx.storagePorts.rules.deleteFailureIsStorageError, false);
  });

  for (const [logical, source] of PAIRS) {
    it('resolves ' + logical + ':' + source + ' as a whole port', function () {
      const port = ctx.storagePorts.resolve({ logical, source });
      assert.equal(typeof port.storage.findFiltered, 'function');
      const step = port.intentFactory({ bus: ctx.bus });
      for (const method of ['plan', 'write', 'planBatch']) assert.equal(typeof step[method], 'function', method);
      assert.equal(port.validate({ any: 'document' }, 'create'), undefined);
      assert.equal(port.validate({ any: 'document' }, 'patch'), undefined);
      assert.equal(port.classify(new Error('any failure'), { read: false }), null);
      assert.equal(port.classify(Object.assign(new Error('pool'), { code: 'STORAGE_BUSY' }), { read: true }), null);
    });
  }

  it('refuses a source it does not offer', function () {
    assert.throws(() => ctx.storagePorts.resolve({ logical: 'entries', source: 'other' }), TypeError);
  });

  it('the API v3 collections are built over the v3 ports', function () {
    const app = require('express')();
    app.set('enabledCollections', ['entries', 'treatments']);
    app.setENVTruthy = () => false;
    require('../lib/api3/generic/setup')(ctx, require('../lib/server/env')(), app);
    const col = app.get('collections').treatments;
    assert.equal(typeof col.storage.findFiltered, 'function');
    assert.equal(typeof col.intentFactory, 'function');
    assert.equal(col.classify(new Error('any failure'), { read: true }), null);
    assert.equal(col.validate({ }, 'create'), undefined);
  });
});
