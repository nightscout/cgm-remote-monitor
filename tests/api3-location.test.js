'use strict';

const withPorts = require('./fixtures/storage-ports');

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const insert = require('../lib/api3/generic/create/insert');
const replace = require('../lib/api3/generic/update/replace');

describe('API3 document Location headers', function () {
  for (const identifier of ['8c59e104-14cf-5bac-90e2-a47e502baaac', '65b000000000000000000001']) {
    for (const deduplicate of [false, true]) {
      it('uses the collection resource for ' + (deduplicate ? 'deduplicated ' : 'created ') + identifier, async function () {
        const doc = {identifier, date: 1704067200000, utcOffset: 0, app: 'location-fixture', device: 'fixture'};
        const res = {headers: {}, setHeader(name, value) {this.headers[name] = value;},
          status(code) {this.statusCode = code; return this;}, json(body) {this.body = body; return this;}};
        const ctx = {bus: new EventEmitter()};
        const opCtx = {ctx, auth: {shiros: [{check: () => true}]}, res,
          // Location must not depend on arbitrary request URL/proxy metadata.
          req: {baseUrl: '/\\external.example', path: '/elsewhere', headers: {host: 'external.example'}},
          col: withPorts.collection({colName: 'treatments', autoPrune() {}, storage: {
            insertOne: async () => identifier, replaceOne: async () => 1,
            // write-contract Q-A: the step resolves the stored _id first and
            // reads the record back by it for the cache
            resolveOne: async () => ['5f00000000000000000000a1'], findByIds: async () => []
          }}, ctx)};
        if (deduplicate) await replace(opCtx, {...doc}, {...doc}, {isDeduplication: true});
        else await insert(opCtx, {...doc});
        assert.equal(res.statusCode, deduplicate ? 200 : 201);
        assert.equal(res.headers.Location, '/api/v3/treatments/' + identifier);
        assert.equal(new URL(res.headers.Location, 'https://nightscout.example').origin, 'https://nightscout.example');
        assert.equal(res.body.identifier, identifier);
      });
    }
  }
});
