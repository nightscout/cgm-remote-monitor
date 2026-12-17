'use strict';

const assert = require('node:assert/strict');
const baseLab = require('./tenant-commit-clock-port');
const connect = require('../../lib/storage/postgres-connection');
const createReplay = require('../../lib/storage/postgres-durable-replay');
const { SCHEMA } = require('../../lib/migrations/postgres-check');
const { encodeDocument, decodeDocument } = require('../../lib/storage/postgres-identity');
const scope = require('../../lib/storage/tenant-scope');
const dates = require('../../lib/server/srv-dates');
const SYNTHETIC_DATE = Date.UTC(2026, 10, 1);

module.exports = function replayLab () {
  const lab = baseLab();
  const open = lab.open.bind(lab), close = lab.close.bind(lab), reset = lab.reset.bind(lab);
  lab.makeConsumer = (consumer = 'evaluator', connection = lab.reader, overrides = {}) => createReplay({
    connection, domains: ['entries'], consumer, projectionVersion: 'current-rows-v1', pageSize: 1, maxRows: 100, ...overrides
  });
  lab.open = async () => {
    await open();
    // The evaluator group role reads the rows and the clock and keeps the checkpoint; a second api login is the
    // producer child's writer.
    lab.reader = await connect({ connectionString: await lab.db.login('evaluator'), max: 2, statement_timeout: 10000 });
    lab.childConfig = { connectionString: await lab.db.login('api'), table: lab.table, lean: lab.lean('entries'), tenant: lab.A };
  };
  lab.reset = async () => {
    await reset();
    await lab.admin.query(`DELETE FROM ${SCHEMA}.tenant_consumer_checkpoint`);
  };
  lab.provision = async (consumer = 'evaluator', tenant = lab.A, projection = null, checkpoint = 0, digest) => {
    const handle = lab.makeConsumer(consumer);
    await lab.admin.query(`INSERT INTO ${SCHEMA}.tenant_consumer_checkpoint
      (tenant_id,consumer,contract_digest,checkpoint,projection) VALUES($1,$2,$3,$4,$5::jsonb)`,
    [tenant, consumer, digest || handle.digest, checkpoint, projection === null ? null : JSON.stringify(projection)]);
    return handle;
  };
  lab.persist = (docs, tenant = lab.A) => scope.withTenant(tenant, () => lab.clocks[0].transaction(async () => {
    const modified = dates.next();
    // Lean entries: raw typed rows, one statement per call.
    // entries-date-always-present and the unique (date, type) key: a synthetic
    // reading sent without them gets a date of its own, derived from its ObjectId.
    await lab.upsertLean(lab.raw[0], 'entries', docs.map(input => decodeDocument(encodeDocument({
      type: 'sgv', date: SYNTHETIC_DATE + parseInt(String(input._id).slice(-6), 16), ...input, srvModified: modified }))));
    return modified;
  }));
  lab.checkpoint = async (consumer = 'evaluator', tenant = lab.A) =>
    (await lab.admin.query(`SELECT checkpoint,projection,contract_digest FROM ${SCHEMA}.tenant_consumer_checkpoint
      WHERE tenant_id=$1 AND consumer=$2`, [tenant, consumer])).rows[0];
  lab.typedRows = async (tenant = lab.A) => (await lab.admin.query(
    `SELECT id_kind,doc FROM ${lab.relation('entries')} WHERE tenant_id=$1
      ORDER BY "srvModified",id_kind COLLATE "C","_id" COLLATE "C"`, [tenant])).rows;
  lab.close = async () => {
    const errors = [], attempt = async fn => {try {await fn();} catch(error) {errors.push(error);}};
    if (lab.reader) await attempt(() => lab.reader.end());
    await attempt(() => close());
    if (errors.length) throw new globalThis.AggregateError(errors, 'Replay fixture owned cleanup refused');
  };
  return lab;
};

// Compare against independent stored kind metadata, not JSON's string form of
// ObjectId. Both typed identity and all document values remain in the oracle.
module.exports.assertDocuments = (actual, stored) => assert.deepEqual(actual, stored.map(decodeDocument));
