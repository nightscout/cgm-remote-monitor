'use strict';

const replayLab = require('./tenant-durable-replay');
const replay = require('../../lib/storage/postgres-durable-replay');
const evaluator = require('../../lib/data/tenant-projection-evaluator');
const collection = require('../../lib/storage/postgres-collection-intent');
const environment = require('../../lib/server/tenant-app/environment');
const views = require('../../lib/data/views');
const { encodeDocument, decodeDocument } = require('../../lib/storage/postgres-identity');
const scope = require('../../lib/storage/tenant-scope');
const dates = require('../../lib/server/srv-dates');
const clock = require('../lib/views-replay/clock');

module.exports = function evaluatorLab () {
  const lab = replayLab();
  const open = lab.open.bind(lab);
  const domains = evaluator.domains;
  lab.tables = Object.fromEntries(domains.map(logical => [logical, lab.namespaces[logical] + '.' + logical]));
  lab.env = environment({ settings: { enable: ['bgnow', 'delta', 'direction', 'rawbg', 'iob', 'cob',
    'profile', 'basal', 'pump', 'openaps', 'loop', 'timeago', 'simplealarms', 'devicestatus'],
  thresholds: { bgHigh: 200, bgTargetTop: 180, bgTargetBottom: 80, bgLow: 55 } } });
  lab.language = require('../../lib/language')();
  lab.stats = async () => ({ dataSize: 10000, indexSize: 1000 });
  lab.open = async () => {
    await open();
    for (const logical of domains) {
      await lab.admin.query(`GRANT USAGE ON SCHEMA "${lab.namespaces[logical]}" TO "${lab.readerRole}"`);
      // Lean entries/treatments and sealed device status: the read view plus the physical rows, the
      // sealed days and the storage keys a resident read touches (the deployment's reader grants).
      const sealed = logical === 'devicestatus' && require('../../lib/storage/devicestatus-sealing').selected(lab.catalogues[logical]);
      if (lab.lean(logical) || sealed) await require('./tenant-insertion-grants').grant(lab.admin, { namespace: lab.namespaces[logical], domain: logical,
        role: lab.readerRole, mode: 'reader', catalogue: lab.catalogues[logical], storageKeysNamespace: lab.storageKeys });
      else await lab.admin.query(`GRANT SELECT ON "${lab.namespaces[logical]}"."${logical}" TO "${lab.readerRole}"`);
    }
  };
  lab.consumer = (consumer = 'clinical-view', connection = lab.reader) => replay({ connection,
    checkpointTable: lab.replayNamespace + '.tenant_consumer_checkpoint',
    clockTable: lab.namespaces.clock + '.tenant_write_clock', domains: lab.tables,
    leanDomains: domains.filter(logical => lab.lean(logical)), storageKeysNamespace: lab.storageKeys,
    consumer, projectionVersion: 'clinical-current-rows-v1', pageSize: 3, maxRows: 10000 });
  lab.provisionView = async (tenant = lab.A, { checkpoint = 0, projection = null } = {}) => {
    const handle = lab.consumer();
    await lab.admin.query(`INSERT INTO "${lab.replayNamespace}".tenant_consumer_checkpoint
      (tenant_id,consumer,contract_digest,checkpoint,projection) VALUES($1,$2,$3,$4,$5::jsonb)`,
    [tenant, 'clinical-view', handle.digest, checkpoint, projection === null ? null : JSON.stringify(projection)]);
    return handle;
  };
  lab.evaluator = (tenant = lab.A, extra = {}) => evaluator({ tenant, replay: lab.consumer(), connection: lab.reader,
    env: lab.env, language: lab.language, dbstats: lab.stats, maxRows: 10000, maxBytes: 4 * 1024 * 1024, ...extra });
  lab.persistDomains = (records, tenant = lab.A) => scope.withTenant(tenant, () => lab.clocks[0].transaction(async () => {
    const modified = dates.next();
    for (const [logical, documents] of Object.entries(records)) {
      if (!domains.includes(logical)) throw new Error('Fixture domain not admitted');
      if (lab.lean(logical)) {
        // Lean entries/treatments: raw typed rows, one statement per domain.
        await lab.upsertLean(lab.raw[0], logical, documents.map(input => decodeDocument(encodeDocument({ ...input, srvModified: modified }))));
        continue;
      }
      // Sealed device status (C1(8), C3(3)): the view's INSTEAD OF trigger takes an
      // ObjectId _id and has no ON CONFLICT target, so an existing identity is
      // replaced by UPDATE, otherwise inserted (as the S1 level lab does).
      // Profile keeps its document-layout upsert.
      const table = `"${lab.namespaces[logical]}"."${logical}"`;
      for (const input of documents) {
        const row = encodeDocument({ ...input, srvModified: modified });
        if (logical !== 'devicestatus') {
          await lab.raw[0].query(`INSERT INTO ${table}(tenant_id,id_kind,doc) VALUES($1,$2,$3::jsonb)
            ON CONFLICT(tenant_id,id_kind,"_id") DO UPDATE SET doc=excluded.doc`, [tenant, row.id_kind, JSON.stringify(row.doc)]);
          continue;
        }
        const updated = await lab.raw[0].query(`UPDATE ${table} SET doc=$2::jsonb WHERE tenant_id=$1 AND "_id"=$3`, [tenant, JSON.stringify(row.doc), String(row.doc._id)]);
        if (!updated.rowCount) await lab.raw[0].query(`INSERT INTO ${table}(tenant_id,id_kind,doc) VALUES($1,$2,$3::jsonb)`, [tenant, row.id_kind, JSON.stringify(row.doc)]);
      }
    }
    return modified;
  }));
  // Supported storage writes retain their canonical transaction. Physical
  // deletes and dates:none activity do not allocate public history stamps;
  // the selected product observes them through native transaction intake.
  const port = logical => collection({ connection: lab.clocks[0], table: lab.tables[logical], logical, lean: lab.lean(logical), env: lab.env, source: 'v1/internal' }).storage;
  lab.hardDelete = (logical, query, tenant = lab.A) => scope.withTenant(tenant, () => lab.clocks[0].transaction(() =>
    port(logical).deleteMany(require('../../lib/storage/filter').fromMongo(query), {})));
  lab.updateInPlace = (logical, query, set, tenant = lab.A) => scope.withTenant(tenant, () => lab.clocks[0].transaction(() =>
    port(logical).updateMany(require('../../lib/storage/filter').fromMongo(query), { set }, {})));
  lab.clock = async (tenant = lab.A) => {
    const row = (await lab.admin.query('SELECT last_stamp::text AS stamp, last_delete_stamp::text AS deleted FROM "' + lab.namespaces.clock +
      '".tenant_write_clock WHERE tenant_id=$1', [tenant])).rows[0];
    return { stamp: Number(row.stamp), deleted: Number(row.deleted) };
  };
  lab.fresh = async (tenant, at) => scope.withTenant(tenant, async () => {
    // Independent physical clinical-table reads, not recovered JSON source.
    const stores = Object.fromEntries(domains.map(logical => [logical, collection({ connection: lab.reader,
      table: lab.tables[logical], logical, lean: lab.lean(logical), env: lab.env, source: 'v1/internal' }).storage]));
    const ctx = evaluator.createContext({ env: lab.env, language: lab.language,
      storage: logical => stores[logical], dbstats: lab.stats });
    const instance = views(lab.env, ctx);
    const set = await new Promise((resolve, reject) => instance.materialise('properties', { now: at },
      (error, value) => error ? reject(error) : resolve(value)));
    return instance.evaluateCycle(set);
  });
  lab.at = async (at, fn) => {
    clock.install(); clock.pin(at);
    try { return await fn(); } finally { clock.uninstall(); }
  };
  lab.checkpointView = tenant => lab.checkpoint('clinical-view', tenant);
  return lab;
};
