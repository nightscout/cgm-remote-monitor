'use strict';

const {createHash} = require('node:crypto');
const idForms = require('../server/object-id-forms');
const reads = require('../server/storage-reads');

// A reserved, source-stable identifier opts a Note in to insert-once.
// Recognise the existing Tidepool alarm format at this boundary only.
const namespace = /^(import-note|tidepool-alarm)-[a-f0-9]{64}$/;
const digest = identifier => createHash('sha256').update(identifier).digest('hex');

const projection = {_id: 1, identifier: 1, eventType: 1, enteredBy: 1, insulin: 1, carbs: 1
  , preBolus: 1, 'tidepool.type': 1, 'tidepool.subType': 1, 'tidepool.alarmType': 1};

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
  const existing = await reads.findOne(storage, filter, {...projection, isValid: 1, srvCreated: 1, srvModified: 1});
  const key = digest(identifier);
  const id = idForms.toStoredId(key.slice(0, 24));
  const receipt = await reads.findOne(storage.importReceipts(), {_id: key});
  if (receipt) {
    // A concurrent insert may have committed and lost its response before
    // its receipt recheck. A retry can finish that same conditional cleanup.
    if (existing && id.equals(existing._id) && existing.isValid !== false && protectedNote(existing) &&
        Number.isFinite(existing.srvCreated) && existing.srvCreated === existing.srvModified) {
      await removeInsertion(storage, existing);
    }
    return {id: receipt.recordId, deleted: true};
  }
  if (existing) return {id: existing._id, deleted: existing.isValid === false};
  return {id, insert: true};
}

// Another worker could have inserted and deleted the same note after our
// lookup but before our upsert. Remove only our own unedited insertion.
async function deletedDuringInsert (storage, doc) {
  const receipt = await reads.findOne(storage.importReceipts(), {_id: digest(doc.identifier)});
  if (!receipt) return false;
  await removeInsertion(storage, doc);
  doc._id = receipt.recordId;
  return true;
}

async function removeInsertion (storage, doc) {
  const filter = {_id: doc._id, identifier: doc.identifier, srvModified: doc.srvModified, srvCreated: doc.srvCreated};
  await storage.deleteMany(reads.toFilter(filter), {v1: true});
}

// Before a hard delete, keep only a digest and the original reply id. A
// failed receipt write must leave the treatment in place. Retrying a failed
// delete is harmless. No treatment contents go into the receipt collection.
async function remember (storage, rows) {
  const ops = [];
  for (const row of rows) {
    if (!protectedNote(row)) continue;
    const key = digest(row.identifier);
    ops.push({filter: reads.toFilter({_id: key}), doc: {_id: key, recordId: row._id}, insertOnly: true});
  }
  if (ops.length) await storage.importReceipts().bulkUpsert(ops, {mode: 'replace', v1: true});
}

async function beforeDelete (storage, filter) {
  if (!storage.importReceipts) return;
  const rows = await reads.findAll(storage, {$and: [filter, {identifier: {$regex: namespace.source}}]},
    {projection});
  await remember(storage, rows);
}

module.exports = {projection, protectedNote, target, beforeDelete, remember, deletedDuringInsert};
