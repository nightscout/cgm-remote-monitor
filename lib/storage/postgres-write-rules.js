'use strict';

// The write rules of the PostgreSQL backend: what a multitenant write does
// differently from MongoDB's rules (lib/storage/write-intent.js mongoRules).
// The PostgreSQL intent steps pass this set to the shared rule engine
// (postgres-collection-intent.js, postgres-entries-intent.js) and the storage
// ports hand it out as storagePorts.rules. Each rule is one contract clause;
// a change to a schema object it depends on is made here, never in a handler:
//   idForm, socketId                    primary key (tenant, oid)          C4(1)
//   entryKey, v3EntriesMatch,
//   socketEntryInsert                   unique entries_tenant_date_type    C4(3)
//   prepareEntry                        date always present                C4(4)
//   serverDates                         the write-clock table              C4(6)
//   clientIds                           NSCLIENT_ID is not a client id     C4(3)
//   canonicalDevicestatusCreatedAt      the follower window reads it       C1(1)

const { ObjectId } = require('mongodb');
const intent = require('./write-intent');
const tenantScope = require('./tenant-scope');
const idForms = require('../server/object-id-forms');
const srvDates = require('../server/srv-dates');
const entryDate = require('../server/entry-date');
const reads = require('../server/storage-reads');
const v1Writes = require('../server/storage-writes');
const mergePatch = require('../server/merge-patch');
const softDeleted = require('../server/soft-deleted');
const fallbackKey = require('../server/treatment-fallback-key');
const v3Utils = require('../api3/storage/mongoCollection/utils');

const kit = intent.ruleKit;

// record-identity-parity (3), maintainer 2026-11-28: a multitenant `_id` is
// always an ObjectId, and a bad one gets single site's v1 handling per
// collection (lib/server/object-id-forms.js). The socket and the in-process
// forms apply it; single site's socket keeps a non-ObjectId `_id` as given (a
// known difference the ruling confirms). No read: no string form of an id can
// be stored here.
//   entries, treatments  the v1 `treatment-uuid` form: a 24-hex string is its
//                        ObjectId; any other string is dropped and, under
//                        UUID_HANDLING, becomes the identifier; a number or
//                        an empty value is dropped (the server assigns one)
//   every other          the v1 routes' rule (lib/api/shared/
//                        objectid-validation.js): absent or null is new, a
//                        24-hex string or an ObjectId is that ObjectId,
//                        anything else is refused (IdRefusedError, 400)

// The ObjectId an `_id` names, undefined for none (absent or null), or a
// refusal (the v1 routes' rule).
function objectIdOrRefuse (id) {
  if (id === undefined || id === null) return undefined;
  if (id instanceof ObjectId) return id;
  if (idForms.isHexId(id)) return new ObjectId(id);
  throw new intent.IdRefusedError(id);
}

// The v1 rule of the two collections that take the `stored-or-new` form
// (food, activity).
function idForm (id) {
  return objectIdOrRefuse(id) || new ObjectId();
}

const ID_RULES = Object.freeze({ entries: 'treatment-uuid', treatments: 'treatment-uuid' });

// The socket's `_id` form, applied to the document in place (see above).
async function socketId (storage, doc, scope) {
  const form = ID_RULES[scope && scope.name];
  if (form) {
    kit.DOC_ID_FORMS[form](doc, (scope && scope.env) || { });
    return;
  }
  const formed = objectIdOrRefuse(doc._id);
  if (formed === undefined) delete doc._id;
  else doc._id = formed;
}

// resend-match-declared-typed-key: the key is (date, type), the unique index
// entries_tenant_date_type; date is always present (prepareEntry). Recorded
// differences from single site's sysTime key: two entries with one date and
// type but different sysTime are one record; one whose dateString disagrees
// with its date is keyed by the date. Null when the entry has no type.
function entryKey (doc) {
  if (typeof doc.type === 'string' && doc.type !== '' && typeof doc.date === 'number' && Number.isFinite(doc.date)) {
    return { date: { $eq: doc.date }, type: { $eq: doc.type } };
  }
  return null;
}

// entries-date-always-present: an entry is stored with a date (from sysTime,
// which v1 just derived from dateString first).
function prepareEntry (doc) {
  entryDate.assignEntryDate(doc);
}

const serverDates = Object.freeze({
  // Planning owns no cursor. The transaction finalizes these exact fields
  // before writing; a no-op reply takes its dates from the stored record.
  plan (doc) {
    tenantScope.requireTenant('entries plan');
    delete doc.srvModified; delete doc.srvCreated;
    return null;
  },
  // An entry acknowledged without a write has no new history cursor. Preserve
  // stored metadata (including its absence) instead of exposing a draft.
  reply (doc, stored) {
    tenantScope.requireTenant('entries reply');
    for (const field of ['srvModified', 'srvCreated']) {
      if (stored[field] === undefined) delete doc[field];
      else doc[field] = stored[field];
    }
  },
  // `assignments` are the plan's own server-date assignments (write-intent's
  // planEntries); a plan that is not a genuine entries plan has none.
  finalize (plan, assignments) {
    const allocator = srvDates.allocationContext();
    if (!allocator) {
      tenantScope.requireTenant('entries finalization');
      if (plan.docs.some((doc, index) => !plan.skipped.has(index))) {
        throw Object.assign(new Error('Multitenant history writes require a database clock transaction'),
          { code: 'TENANT_WRITE_CLOCK_REQUIRED' });
      }
      return;
    }
    if (!assignments) throw new Error('Tenant write clock requires a genuine entries plan');
    assignments.forEach((assignment, index) => {
      if (plan.skipped.has(index) || assignment.allocator === allocator) return;
      const { doc, fields, insert, expected } = assignment;
      if (plan.docs[index] !== doc || plan.ops[index].updateOne.update.$set !== fields ||
          plan.ops[index].updateOne.update.$setOnInsert !== insert ||
          doc.srvModified !== expected || fields.srvModified !== expected || insert.srvCreated !== expected) {
        throw new Error('Entries server-date assignments changed before finalization');
      }
      const value = srvDates.next();
      doc.srvModified = value;
      fields.srvModified = value;
      insert.srvCreated = value;
      assignment.expected = value;
      assignment.allocator = allocator;
    });
  }
});

// A single snapshot can settle a complete, read-only entries re-send. Any
// missing, ambiguous or deleted identity falls back to the ordinary decision
// under the history fence. Partial observations never influence a later write.
function entryResendProbe (storage, plan) {
  if (!kit.isEntriesPlan(plan) || !plan.docs.length || !kit.resendWritesNothing(plan.env) ||
      !plan.docs.every(doc => kit.hasEntryIdentifier(doc) && !Object.hasOwn(Object.prototype, doc.identifier))) return null;
  return async function probe () {
    const ids = [...new Set(plan.docs.map(doc => doc.identifier))];
    const query = kit.entryIdentifierQuery({ $in: ids }, plan.env, plan.rule, 'target', ['driver-first', 'p4']);
    const rows = await reads.findAll(storage, query, {
      projection: { _id: 1, identifier: 1, isValid: 1, srvModified: 1, srvCreated: 1 }, sort: { _id: -1 }
    });
    const matches = new Map();
    for (const row of rows) {
      // Preserve the full query semantics for non-scalar legacy values.
      if ((row.identifier !== undefined && typeof row.identifier !== 'string') ||
          (row.isValid !== undefined && typeof row.isValid !== 'boolean')) return null;
      const keys = new Set([row.identifier]);
      if (plan.env.uuidHandling && typeof row._id === 'string') keys.add(row._id);
      for (const key of keys) matches.set(key, matches.has(key) ? null : row);
    }
    const found = plan.docs.map(doc => matches.get(doc.identifier));
    if (found.some(row => !row || softDeleted.isDeleted(row))) return null;
    const outcome = intent.resendOutcome(plan.env, 'entries', 'identifier', plan.rule.onMatch);
    const items = found.map((row, i) => {
      plan.docs[i]._id = row._id;
      serverDates.reply(plan.docs[i], row);
      return kit.resendItem(i, outcome, row, 'identifier');
    });
    return { items, event: null, adapter: null, prepared: plan.prepared };
  };
}

// The immutable fields API v3 refuses to change on a deduplicated POST
// (update/validate.js), which a collision takes from the stored record.
const V3_COLLISION_KEPT = Object.freeze(['identifier', 'utcOffset', 'device', 'app']);

// API v3 entries create: identifier first, then the declared key
// (date, type) over every record, with or without an identifier (the unique
// key admits no second record). A holder with its own identifier keeps it,
// and the reply names it in `identifier` (AndroidAPS keeps
// responseBody.identifier); the body is merged (RFC 7386); a deleted holder
// is revived by the merge. A holder without an identifier is the single-site
// fallback match (it takes the POST's identifier, replaced as before).
async function v3EntriesKeyed (storage, doc, clauses) {
  if (clauses.length > 0) {
    const named = await storage.findOneFilter({ $or: clauses }, { });
    if (!named) throw new Error('empty result');
    if (named.length > 0) return named[0];
  }
  if (typeof doc.type !== 'string' || doc.type === '' || typeof doc.date !== 'number' || !Number.isFinite(doc.date)) return null;
  const held = await storage.findOneFilter({ $and: [{ date: { $eq: doc.date } }, { type: { $eq: doc.type } }] }, { }, { normalize: false, limit: 1 });
  if (!held) throw new Error('empty result');
  if (held.length === 0) return null;
  const stored = held[0];
  if (typeof stored.identifier === 'string' && stored.identifier !== '' && stored.identifier !== doc.identifier) {
    V3_COLLISION_KEPT.forEach(function keep (field) {
      if (stored[field] !== undefined) doc[field] = stored[field];
    });
    Object.defineProperty(doc, kit.KEY_COLLISION, { value: true, configurable: true });
  }
  v3Utils.normalizeDoc(stored);
  return stored;
}

// The API v3 identifying match of an entry: the record (or null), never
// undefined. `match` is the path's identifier rule.
async function v3EntriesMatch (storage, doc, clauses, match) {
  const keyed = await v3EntriesKeyed(storage, doc, clauses);
  if (!keyed || doc[kit.KEY_COLLISION] || match.pick !== 'p4' || !doc.identifier || keyed.identifier !== doc.identifier) return keyed;
  return (await kit.v3P4Pick(storage, doc.identifier, doc, 'entries', 'v3 re-send')) || keyed;
}

// entries-key-collision-replies: the socket dbAdd of an entry whose
// (date, type) a stored record holds applies the v1 merge (RFC 7386 of the
// body, the stored _id, identifier and srvCreated kept, srvModified new, a
// deleted record revived as v1's $unset of isValid does). One read on the
// unique key. Null when no record holds the key or the entry has no type.
async function socketEntryKeyMatch (storage, doc, rule) {
  if (typeof doc.type !== 'string' || doc.type === '' || typeof doc.date !== 'number' || !Number.isFinite(doc.date)) return null;
  const stored = await reads.findOne(storage, { date: { $eq: doc.date }, type: { $eq: doc.type } });
  if (!stored) return null;
  const holds = typeof stored.identifier === 'string' && stored.identifier !== '';
  const parts = kit.mergeParts(rule, stored, doc, ['srvCreated', 'srvModified'].concat(holds ? ['identifier'] : [ ]));
  srvDates.stampModified(parts.set);
  console.log(kit.LOG_DEDUP + 'Entry key match; merging into existing _id=' + kit.loggedId(stored._id));
  const update = mergePatch.toMongo(parts);
  if (Object.keys(update).length > 0) await v1Writes.update(storage, { _id: stored._id }, update, { one: true });
  const merged = kit.withRecord(kit.item(0, 'merged', stored._id, stored.identifier), kit.mergedRecord(stored, parts));
  merged.stored = merged.record;
  return { items: [merged], adapter: null };
}

// entries-date-always-present, entries-key-collision-replies: a socket entry
// is dated, and one landing on a stored (date, type) is that record's
// re-send, merged as v1 merges it. Called before the insert, and again with
// the insert's error: when another write stored this key first
// (postgres-entries-write.js maps entries_tenant_date_type to keyPattern
// { date, type }) the entry is merged into it, once.
async function socketEntryInsert (storage, doc, rule, err) {
  if (err === undefined) entryDate.assignEntryDate(doc);
  else {
    if (!kit.isEntriesKeyDuplicate(err)) return null;
    delete doc.srvCreated; delete doc.srvModified;
  }
  return socketEntryKeyMatch(storage, doc, rule);
}

// nsclient-id-out-of-client-ids (maintainer, 2026-11-28): NSCLIENT_ID is not a
// client identity here. A document that carries it is matched by its
// collection's ordinary resend key, and the field is stored and read back
// unchanged; a write without client ids may then match a stored AndroidAPS 2.8
// record with the same time, type and amounts (accepted by the ruling).
// Single site keeps it until a later release.
const CLIENT_IDS = Object.freeze(fallbackKey.CLIENT_IDS.filter(function (field) { return field !== 'NSCLIENT_ID'; }));

module.exports = Object.freeze({
  idForm
  , socketId
  , entryKey
  , prepareEntry
  , v3EntriesMatch
  , socketEntryInsert
  , serverDates
  , clientIds: function clientIds ( ) { return CLIENT_IDS; }
  // devicestatus-created-at-canonical: device status is stored with v1's
  // canonical created_at.
  , canonicalDevicestatusCreatedAt: true
  // What the v1 modules and routes do with a failed write: an activity
  // DELETE that failed is answered as a failure, a treatment or profile write
  // that failed is not announced (no event for a write that did not commit), and a failed device-status write keeps its error.
  , activityDeleteFailureIsAnswered: true
  , failedWriteIsAnnounced: false
  // A treatments or device-status DELETE that failed for a reason the port
  // does not recognise answers 500 "Storage Error".
  , deleteFailureIsStorageError: true
  , statusWriteFailure: function statusWriteFailure (err) { return err; }
  , entryResendProbe
});
