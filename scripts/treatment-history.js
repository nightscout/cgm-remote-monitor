'use strict';

// Offline, single-writer maintenance. AAPS 4.0.0 pages by millisecond in
// groups of 500. Reissue the whole tie because clients can have different
// subsets. Never change event dates, identifiers or validity.
const {MongoClient, ObjectId, BSON} = require('mongodb');
const {collectionNames} = require('./diagnose-data');
const {storageURI} = require('../lib/cli/commands/diagnose');
const clock = require('../lib/server/srv-dates');
const {FUTURE_SKEW} = require('../lib/storage/read-contract');

const journalName = 'nightscout_history_repairs';
const page = 500;
const maxRecords = 50000;
const numeric = {$type: 'number', $not: {$type: 'array'}};

class Stop extends Error {}
function check(condition, message) {
  if (!condition) throw new Stop(message);
}

// Stream the index. Include invalidated rows, just like v3 history. Keep
// bounded state even if a large import has many distinct oversized groups.
async function scan(col) {
  const report = {scanned: 0, largestGroup: 0, groupsOver500: 0, affected: 0};
  const groups = [];
  let time, count = 0;
  function finish() {
    report.largestGroup = Math.max(report.largestGroup, count);
    if (count <= page) return;
    report.groupsOver500++;
    report.affected += count;
    if (report.affected <= maxRecords) groups.push({time, count});
  }
  const cursor = col.find({srvModified: numeric}, {
    projection: {_id: 0, srvModified: 1}, sort: {srvModified: 1},
    hint: {srvModified: 1}, batchSize: 1000, maxTimeMS: 120000
  });
  try {
    for await (const {srvModified} of cursor) {
      check(Number.isSafeInteger(srvModified) && srvModified >= 0, 'Review invalid sync timestamps first.');
      if (srvModified !== time) {
        finish();
        time = srvModified;
        count = 0;
      }
      count++;
      report.scanned++;
    }
    finish();
    return {report, groups, latest: time};
  } finally { await cursor.close(); }
}

function validId(id) {
  return id instanceof ObjectId || (typeof id === 'string' && id.length > 0 && id.length <= 128);
}

// One durable, bounded plan per configured collection. Re-scanning alone
// after an interrupted batch would miss a tie that has shrunk to <=500.
async function prepare(db, names, col, scanResult) {
  const {report, groups, latest} = scanResult;
  check(report.affected <= maxRecords, 'Over 50000 affected records. Plan a supervised recovery.');
  for (const group of groups) {
    const docs = await col.find({srvModified: {$eq: group.time, $not: {$type: 'array'}}},
      {projection: {_id: 1}, limit: group.count + 1}).toArray();
    check(docs.length === group.count && docs.every(d => validId(d._id)),
      'Group changed or has unsupported IDs. Check the data before retrying.');
    group.ids = docs.map(doc => doc._id);
  }
  const env = {};
  for (const [key, value] of Object.entries(names)) env[key + '_collection'] = value;
  await clock.restore(db, env);
  const start = clock.next();
  check(start > latest && start + report.affected <= Date.now() + FUTURE_SKEW,
    'Review server clocks and future timestamps before recovery.');
  const plan = {_id: names.treatments, run: new ObjectId(), start, latest, groups};
  check(BSON.calculateObjectSize(plan) <= 12000000, 'Recovery plan too large.');
  return plan;
}

function targets(plan) {
  const {start, latest, groups} = plan;
  const invalid = 'Invalid recovery plan. Keep writers stopped and review the backup.';
  check(plan.run instanceof ObjectId && Number.isSafeInteger(start) && Number.isSafeInteger(latest)
    && start > latest && Array.isArray(groups) && groups.length, invalid);
  const rows = [];
  const seen = new Set();
  for (const {time, ids, count} of groups) {
    check(Number.isSafeInteger(time) && time >= 0 && time <= latest && Array.isArray(ids)
      && ids.length === count && count > page && rows.length + count <= maxRecords, invalid);
    for (const id of ids) {
      check(validId(id), invalid);
      const key = typeof id + ':' + id;
      check(!seen.has(key), invalid);
      seen.add(key);
      rows.push({id, time, target: start + rows.length});
    }
  }
  check(start + rows.length <= Date.now() + FUTURE_SKEW, invalid);
  return rows;
}

// Verify the entire plan before a resume, including rows already completed.
// Recheck afterwards before removing the only record of the original ties.
async function pendingWrites(col, plan, rows) {
  const changed = 'History changed. Keep writers stopped and review the recovery plan.';
  const ops = [];
  for (let i = 0; i < rows.length; i += page) {
    const batch = rows.slice(i, i + page);
    const docs = await col.find({_id: {$in: batch.map(r => r.id)}},
      {projection: {srvModified: 1}}).toArray();
    const times = new Map(docs.map(doc => [typeof doc._id + ':' + doc._id, doc.srvModified]));
    for (const {id, time, target} of batch) {
      const current = times.get(typeof id + ':' + id);
      if (current === target) continue;
      check(current === time, changed);
      ops.push({updateOne: {
        filter: {_id: id, srvModified: {$eq: time, $not: {$type: 'array'}}},
        update: {$set: {srvModified: target}}
      }});
    }
  }
  const moved = await col.countDocuments({srvModified: {$gt: plan.latest}});
  check(moved === rows.length - ops.length, changed);
  return ops;
}

async function recover(db, names, mode, col = db.collection(names.treatments)) {
  const collections = Object.values(names);
  check(!collections.includes(journalName) && collections.filter(name => name === names.treatments).length === 1
    && col.collectionName === names.treatments, 'Use a dedicated treatment collection and reserve the recovery journal name.');
  const journal = db.collection(journalName);
  let plan = await journal.findOne({_id: names.treatments});
  if (mode === 'scan') {
    const {report} = await scan(col);
    return {...report, pending: !!plan};
  }
  if (mode === 'apply') {
    check(!plan, 'Pending recovery. Keep writers stopped and use --resume.');
    const result = await scan(col);
    if (!result.report.affected) return {reissued: 0};
    plan = await prepare(db, names, col, result);
    await journal.insertOne(plan);
  } else {
    check(mode === 'resume' && plan, 'No pending recovery for this collection.');
  }
  const rows = targets(plan);
  const ops = await pendingWrites(col, plan, rows);
  for (let i = 0; i < ops.length; i += page) {
    const batch = ops.slice(i, i + page);
    const result = await col.bulkWrite(batch, {ordered: true});
    check(result.modifiedCount === batch.length, 'Incomplete update. Keep writers stopped and review before resuming.');
  }
  check(!(await pendingWrites(col, plan, rows)).length, 'Verification failed. Keep writers stopped.');
  const done = await journal.deleteOne({_id: names.treatments, run: plan.run});
  check(done.deletedCount === 1, 'Recovery plan changed. Check for another writer.');
  return {reissued: rows.length};
}

async function main(args) {
  const mode = args.length ? args[0].slice(2) : 'scan';
  check(!args.length || (['--apply', '--resume'].includes(args[0]) && args.length === 3
    && args.includes('--offline') && args.includes('--backup-confirmed')),
  'Usage: node scripts/treatment-history.js [--apply|--resume --offline --backup-confirmed]');
  const uri = storageURI(process.env);
  check(uri, 'Set the Nightscout database connection first.');
  const client = new MongoClient(uri, {maxPoolSize: 1, serverSelectionTimeoutMS: 10000,
    readPreference: 'primary', writeConcern: {w: 'majority', j: true}});
  try {
    await client.connect();
    const report = await recover(client.db(), collectionNames(process.env), mode);
    console.log(JSON.stringify(report));
  } finally { await client.close(); }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  // Driver errors may contain credentials or document values.
  console.error(error instanceof Stop ? error.message :
    'History operation failed. Check connection, permissions and srvModified index. If writing, stay offline and check for a pending recovery.');
  process.exitCode = 1;
});
module.exports = {recover, journalName};
