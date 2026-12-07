'use strict';

// GET /api/v3/lastModified answers a storage refusal as the other v3
// operations do: as the failing collection's storage port classifies it (the
// PostgreSQL ports' tenant-app/storage-unavailable.js: a typed 503 with
// Retry-After). A port that classifies nothing (MongoDB's) keeps the 500.

const assert = require('node:assert/strict');
const http = require('node:http');
const { PassThrough } = require('node:stream');
const express = require('express');
const shiro = require('shiro-trie');
const authentication = require('../lib/api3/tenant-authentication');
const lastModified = require('../lib/api3/specific/lastModified');

function busy () {
  // The shape postgres-connection.js storageRefusal gives a pool checkout timeout.
  return Object.assign(new Error('PostgreSQL connection pool had no free client in time; nothing was written',
    { cause: new Error('timeout exceeded when trying to connect') }), { code: 'STORAGE_BUSY', retryAfter: 1, phase: 'checkout' });
}

function app (cols) {
  const a = express();
  a.set('collections', cols);
  a.use(lastModified(a, {}, {}));
  return a;
}

function get (handler) {
  return new Promise((resolve, reject) => {
    const req = new http.IncomingMessage(new PassThrough());
    req.method = 'GET'; req.url = '/lastModified'; req.headers = { accept: 'application/json' };
    const permissions = shiro.new(); permissions.add('api:*:read');
    authentication.bind(req, { shiros: [permissions] });
    const res = new http.ServerResponse(req);
    res.req = req;
    res.end = function (body) {
      resolve({ status: this.statusCode, retryAfter: this.getHeader('retry-after'), body: body ? JSON.parse(String(body)) : null });
    };
    handler(req, res, error => error ? reject(error) : resolve({ status: 404 }));
  });
}

const fine = name => ({ colName: name, storage: { async getLastModified () { return { srvModified: 5 }; } } });
const classify = require('../lib/server/tenant-app/storage-unavailable').classify;
const failing = (name, hook) => ({ colName: name, storage: { async getLastModified () { throw busy(); } },
  classify: hook ? classify : () => null });

describe('API3 lastModified storage refusal', function () {
  let log;
  beforeEach(function () { log = console.error; console.error = () => {}; });
  afterEach(function () { console.error = log; });

  it('answers a refused collection read as the collection\'s port classifies it: 503 STORAGE_BUSY and Retry-After', async function () {
    const r = await get(app({ entries: fine('entries'), devicestatus: failing('devicestatus', true) }));
    assert.equal(r.status, 503);
    assert.deepEqual(r.body, { error: 'STORAGE_BUSY' });
    assert.ok(['1', '2'].includes(r.retryAfter), 'Retry-After from 1 to 2 s (retry-after.js), got ' + r.retryAfter);
  });

  it('single site: a collection whose port classifies nothing keeps the 500', async function () {
    const r = await get(app({ entries: fine('entries'), devicestatus: failing('devicestatus', false) }));
    assert.equal(r.status, 500);
  });

  it('answers normally when every collection reads', async function () {
    const r = await get(app({ entries: fine('entries') }));
    assert.equal(r.status, 200);
    assert.equal(r.body.result.collections.entries, 5);
  });
});
