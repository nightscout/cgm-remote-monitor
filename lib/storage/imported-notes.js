'use strict';

const {createHash} = require('node:crypto');
const idForms = require('../server/object-id-forms');
const reads = require('../server/storage-reads');

// A reserved, source-stable identifier opts a Note in to insert-once.
// Recognise the existing Tidepool alarm format at this boundary only.
const namespace = /^(import-note|tidepool-alarm)-[a-f0-9]{64}$/;
const digest = identifier => createHash('sha256').update(identifier).digest('hex');

function protectedNote (doc, submitted) {
  if (submitted || doc.eventType !== 'Note' || doc.preBolus || doc.insulin || doc.carbs ||
      typeof doc.identifier !== 'string' || !namespace.test(doc.identifier)) return false;
  if (doc.identifier.startsWith('import-note-')) return true;
  return doc.enteredBy === 'tidepool' && doc.tidepool?.type === 'deviceEvent' &&
    doc.tidepool.subType === 'alarm' && typeof doc.tidepool.alarmType === 'string' && !!doc.tidepool.alarmType;
}

// A live note is its own receipt. Never reserve an identifier before the
// first insert. A lost response can therefore be retried on either side of
// the commit. Older imports can have an arbitrary (non-deterministic) _id.
async function target (storage, filter, identifier) {
  const existing = await reads.findOne(storage, filter, {_id: 1, isValid: 1});
  if (existing) return {id: existing._id, deleted: existing.isValid === false};
  const key = digest(identifier);
  const receipt = await reads.findOne(storage.importReceipts(), {_id: key});
  if (receipt) return {id: receipt.recordId, deleted: true};
  return {id: idForms.toStoredId(key.slice(0, 24)), insert: true};
}

// Another worker could have inserted and deleted the same note after our
// lookup but before our upsert. Remove only our own unedited insertion.
async function deletedDuringInsert (storage, doc) {
  const receipt = await reads.findOne(storage.importReceipts(), {_id: digest(doc.identifier)});
  if (!receipt) return false;
  const filter = {_id: doc._id, identifier: doc.identifier, srvModified: doc.srvModified};
  await storage.deleteMany(reads.toFilter(filter), {v1: true});
  doc._id = receipt.recordId;
  return true;
}

// Before a hard delete, keep only a digest and the original reply id. A
// failed receipt write must leave the treatment in place. Retrying a failed
// delete is harmless. No treatment contents go into the receipt collection.
async function remember (storage, rows) {
  const ops = [];
  for (const row of rows) {
    if (typeof row.identifier !== 'string' || !namespace.test(row.identifier)) continue;
    const key = digest(row.identifier);
    ops.push({filter: reads.toFilter({_id: key}), doc: {_id: key, recordId: row._id}, insertOnly: true});
  }
  if (ops.length) await storage.importReceipts().bulkUpsert(ops, {mode: 'replace', v1: true});
}

async function beforeDelete (storage, filter) {
  if (!storage.importReceipts) return;
  const rows = await reads.findAll(storage, {$and: [filter, {identifier: {$regex: namespace.source}}]},
    {projection: {_id: 1, identifier: 1}});
  await remember(storage, rows);
}

module.exports = {protectedNote, target, beforeDelete, remember, deletedDuringInsert};
