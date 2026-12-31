'use strict';

// Shared canonical DATA-write handlers extracted without changing socket policy.
const clinicalFields = require('./clinical-fields');
const writeValidation = require('./write-validation');
const reads = require('./storage-reads');
const writeIntent = require('../storage/write-intent');
const failures = require('../storage/failures');
const idForms = require('./object-id-forms');
const ObjectID = require('mongodb').ObjectId;
const { recordForLog, debugLogging: isDebugLogging } = require('./log-privacy');
const devicestatusCreatedAt = require('./devicestatus-created-at');

function isDocument (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function onceReply (callback) {
  if (typeof callback !== 'function') return null;

  var replied = false;
  return function replyOnce (result) {
    if (replied) return;
    replied = true;
    callback(result);
  };
}


function createHandlers ({ env, ctx, authorizationFor, credentialsFor = () => [], beforeWrite = null, clientId = 'forwarded', logPrefix = 'WS: ' }) {
  if (!env || !ctx || typeof authorizationFor !== 'function' || typeof credentialsFor !== 'function' ||
      (beforeWrite !== null && typeof beforeWrite !== 'function')) {
    throw new TypeError('Socket DATA handlers require trusted environment/context and authorization getters');
  }
  const debugLogging = isDebugLogging(env);
  const LOG_WS = logPrefix;
  const handlers = {};
  function register (name, handler) { handlers[name] = handler; }

  // TODO: this would be better to have somehow integrated/improved
  var supportedCollections = {
    'treatments': env.treatments_collection
    , 'entries': env.entries_collection
    , 'devicestatus': env.devicestatus_collection
    , 'profile': env.profile_collection
    , 'food': env.food_collection
    , 'activity': env.activity_collection
  };

  // Socket reads and writes go through the storage interface, labelled
  // 'socket'. `validated` says dbAdd has already applied the domain rules
  // (see lib/storage/write-step.js).
  function socketStore (name, validated) {
    return reads.collection(ctx, env, supportedCollections[name], name
      , validated ? { source: 'socket', validated: true } : { source: 'socket' });
  }

  // The write step over one collection, on the same storage
  // (lib/storage/write-intent.js): every socket write goes through it
  // (WC-STEP-PATCH slices 3 and 6). `storage`, when given, is the storage
  // interface the handler already holds, so the step writes through it.
  function socketStep (name, validated, storage) {
    return reads.intent(ctx, name, 'socket', { storage: storage || function acquired ( ) { return socketStore(name, validated); }
      , env: env, bus: ctx.bus });
  }

  // dbAdd of these collections is matched against the stored records (the
  // step's socket-add rules) and answered from what matched; every other
  // collection's is a plain insert (processGenericDbAdd).
  var dedupedOnAdd = ['treatments', 'devicestatus', 'profile'];

  // A summary of a socket write for the log: the record's values only
  // with DEBUG_LOGGING on. A refusal (`untrusted`) may come from a caller
  // that is not authenticated, so its payload is also redacted and bounded.
  function writeForLog (op, data, untrusted) {
    var envelope = isDocument(data) ? data : null;
    return recordForLog(envelope ? envelope.data : data, {
      op: op
      , collection: envelope ? envelope.collection : undefined
      , client: clientId
      , ref: envelope ? envelope._id : undefined
      , payload: data
      , debug: debugLogging
      , untrusted: untrusted
      , credentials: credentialsFor()
    });
  }

  function safelyNotify (notify) {
    try {
      notify();
    } catch (err) {
      console.error(err);
    }
  }

  // The records a dbUpdate or dbUpdateUnset reached, as stored now: the
  // _ids the write step named (WC-STEP-PATCH release 2, write-contract
  // Q-A: every stored form it wrote, not only the first), or null when it
  // could not name them (over its resolve cap). A step that wrote nothing
  // names nothing, and the record the match addresses is read, as before.
  async function reachedRecords (mongoCollection, updated, match) {
    if (updated === null) return null;
    if (Array.isArray(updated)) {
      return updated.length ? reads.findAll(mongoCollection, { _id: { $in: updated } }) : [ ];
    }
    var found = match ? await reads.findOne(mongoCollection, match.filter) : null;
    return found === null ? [ ] : [found];
  }

  // Tell the cache about the records reachedRecords read; null reloads the
  // collection's cache.
  function announceReached (collection, results) {
    safelyNotify(function () {
      if (results === null) {
        ctx.bus.emit('data-update', {type: collection, op: 'remove', changes: null});
      } else if (results.length) {
        ctx.bus.emit('data-update', {type: collection, op: 'update', changes: ctx.ddata.processRawDataForRuntime(results)});
      }
    });
  }

  // A conditional multi-update may commit an earlier id form before a
  // later form conflicts. The client still receives its existing failure
  // reply, but cached/live state must reflect whatever reached MongoDB.
  async function reconcilePartialWrite (mongoCollection, collection, match, err) {
    if (!mongoCollection || !match || !err || !err.result || !(err.result.modifiedCount > 0)) return;
    try {
      const ids = match.many ? match.filter._id.$in : [match.filter._id];
      // Invalidate first, so an in-flight loader cannot restore an older
      // snapshot and a concurrently deleted form cannot stay in cache.
      ctx.bus.emit('data-update', {type: collection, op: 'remove', changes: ids});
      let changedDuringRead = false;
      const onChange = function (change) {
        if (change && change.type === collection) changedDuringRead = true;
      };
      ctx.bus.on('data-update', onChange);
      let docs;
      try {
        docs = await reads.findAll(mongoCollection, match.filter);
      } finally {
        ctx.bus.removeListener('data-update', onChange);
      }
      // A concurrent writer may have updated the cache after our query's
      // snapshot. Never replace that newer state with an old reread.
      if (changedDuringRead) throw new Error('cache changed during reconciliation');
      if (docs.length) {
        const changes = ctx.ddata.processRawDataForRuntime(docs);
        ctx.bus.emit('data-update', {type: collection, op: 'update', changes: changes});
      }
    } catch {
      console.error('Unable to refresh a partially committed socket update; invalidating cache');
      // Force a full reload of this collection without discarding other
      // cached data. Fall back to the existing global invalidation if the
      // cache is unavailable or does not support this collection.
      try {
        if (!ctx.cache || !ctx.cache.invalidate(collection)) throw new Error('cache unavailable');
      } catch {
        safelyNotify(function () {
          ctx.bus.emit('data-update', {type: collection, op: 'remove', changes: null});
        });
      }
    } finally {
      safelyNotify(function () { ctx.bus.emit('data-received'); });
    }
  }

  function hasValidTreatmentDate (collection, document) {
    if (collection !== 'treatments'
      || !Object.prototype.hasOwnProperty.call(document, 'created_at')) return true;

    try {
      return Number.isFinite(new Date(document.created_at).getTime());
    } catch {
      return false;
    }
  }

  function hasSafeIdentifier (data) {
    if (!Object.prototype.hasOwnProperty.call(data, '_id') || data._id === null) return false;
    return typeof data._id === 'string' || typeof data._id === 'number' || data._id instanceof ObjectID;
  }

  // decision 4 (ID-FIRST-MATCH): with no _id (absent or null), an edit or
  // remove is addressed by a valid identifier (writeIntent.isValidIdentifier,
  // the identifier-format rule of ID-Q6: a placeholder, a blank or
  // over-length string or a non-string addresses nothing). A request that
  // sends an _id is addressed by it alone, as before.
  function addressesByIdentifier (data) {
    return (!Object.prototype.hasOwnProperty.call(data, '_id') || data._id === null)
      && writeIntent.isValidIdentifier(data.identifier);
  }

  // What an edit or remove names, for the step: its _id, else its identifier.
  function addressOf (data) {
    return hasSafeIdentifier(data) ? { _id: data._id } : { identifier: data.identifier };
  }

  function hasSafeDedupFields (collection, document) {
    var fields = {
      treatments: ['NSCLIENT_ID', 'created_at', 'eventType', 'insulin', 'carbs', 'percent', 'absolute', 'duration']
      , devicestatus: ['NSCLIENT_ID', 'created_at']
      , profile: ['NSCLIENT_ID', 'startDate']
    }[collection] || [];

    if (Object.prototype.hasOwnProperty.call(document, '_id')
      && document._id !== null
      && typeof document._id !== 'string'
      && typeof document._id !== 'number'
      && !(document._id instanceof ObjectID)) {
      return false;
    }

    return fields.every(function (field) {
      var value = document[field];
      return !Object.prototype.hasOwnProperty.call(document, field)
        || value === null
        || typeof value !== 'object';
    }) && hasValidTreatmentDate(collection, document);
  }

  function visibleWriteResult (storedDocument, submittedDocument) {
    const authorization = authorizationFor();
    if (authorization && authorization.read) return storedDocument;

    // Keep a deduplication response within the caller's permissions.
    // Without read access, return only the submitted fields plus the
    // record id needed by legacy sync clients.
    var visible = Object.assign({}, submittedDocument);
    if (storedDocument && Object.prototype.hasOwnProperty.call(storedDocument, '_id')) {
      visible._id = storedDocument._id;
    }
    return visible;
  }

  function prepareDbAddDocument (collection, document) {
    if (collection === 'treatments' && !('eventType' in document)) {
      document.eventType = '<none>';
    }
    if (!('created_at' in document)) {
      document.created_at = new Date().toISOString();
    }
    // devicestatus-created-at-canonical: a backend whose rules say so stores
    // device status with v1's canonical created_at.
    if (collection === 'devicestatus' && ctx.storagePorts.rules.canonicalDevicestatusCreatedAt) {
      devicestatusCreatedAt.prepareCreatedAt(document);
    }
  }

  function checkConditions (action, data) {
    if (!isDocument(data)) {
      console.log('WS database call: ', 'Invalid request', writeForLog(action, data, true));
      return { result: 'Invalid request' };
    }

    if (typeof data.collection !== 'string'
      || !Object.prototype.hasOwnProperty.call(supportedCollections, data.collection)) {
      console.log('WS dbUpdate/dbAdd call: ', 'Wrong collection', writeForLog(action, data, true));
      return { result: 'Wrong collection' };
    }

    if (!authorizationFor()) {
      console.log('WS dbUpdate/dbAdd call: ', 'Not authorized', writeForLog(action, data, true));
      return { result: 'Not authorized' };
    }

    if (data.collection === 'treatments') {
      if (!authorizationFor().write_treatment) {
        console.log('WS dbUpdate/dbAdd call: ', 'Not permitted', writeForLog(action, data, true));
        return { result: 'Not permitted' };
      }
    } else {
      if (!authorizationFor().write) {
        console.log('WS dbUpdate call: ', 'Not permitted', writeForLog(action, data, true));
        return { result: 'Not permitted' };
      }
    }

    if (action === 'dbAdd') {
      var documents = Array.isArray(data.data) ? data.data : [data.data];
      if (!Object.prototype.hasOwnProperty.call(data, 'data')
        || !documents.every(isDocument)
        || !documents.every(function (document) {
          return hasSafeDedupFields(data.collection, document);
        })) {
        console.log('WS dbAdd call: ', 'Invalid data', writeForLog(action, data, true));
        return { result: 'Invalid data' };
      }
    }

    if (action === 'dbUpdate' || action === 'dbUpdateUnset') {
      if (!hasSafeIdentifier(data) && !addressesByIdentifier(data)) {
        console.log('WS database call: ', 'Missing or invalid _id', writeForLog(action, data, true));
        return { result: 'Missing or invalid _id' };
      }
      if (!Object.prototype.hasOwnProperty.call(data, 'data') || !isDocument(data.data)) {
        console.log('WS database call: ', 'Invalid data', writeForLog(action, data, true));
        return { result: 'Invalid data' };
      }
    }

    if (action === 'dbRemove' && !hasSafeIdentifier(data) && !addressesByIdentifier(data)) {
      console.log('WS database call: ', 'Missing or invalid _id', writeForLog(action, data, true));
      return { result: 'Missing or invalid _id' };
    }

    return null;
  }

  // dbUpdate message
  //  {
  //    collection: treatments
  //    _id: 'some mongo record id'
  //    data: {
  //      field_1: new_value,
  //      field_2: another_value
  //    }
  //  }
  register('dbUpdate', function dbUpdate (data, callback) {
    var reply = onceReply(callback);

    var check = checkConditions('dbUpdate', data);
    if (check) {
      if (reply) reply(check);
      return;
    }
    // Logged once the write is accepted: a refusal logs its own line.
    const problems = clinicalFields.normalize(data.data, data.collection, { patch: true });
    if (problems.length) {
      if (reply) reply(refusedReply(writeValidation.refusal(data.data, problems, 'record')));
      return;
    }
    console.log(LOG_WS + writeForLog('dbUpdate', data));
    // The records data._id names (the step's socket _id match), resolved
    // now; the write, the read-back and a reconciliation use the same.
    // Addressed by identifier (no _id), the step resolves the record when
    // it writes and leaves the match on the plan (null: none named).
    var planned = socketStep(data.collection).plan({ op: 'update', form: 'merge', target: addressOf(data), fields: data.data });

    // Sanitize free-text fields before persisting the $set update -
    // mirrors the purification applied on dbAdd / REST writes.
    try {
      ctx.purifier.purifyObject(data.data);
    } catch (err) {
      console.error(err);
      if (reply) reply({ result: 'Unable to process update' });
      return;
    }

    (async function () {
      var mongoCollection;
      var updated;
      try {
        mongoCollection = socketStore(data.collection);
        // Through the step: srvModified where API v3 serves the
        // collection, BF-194 for a Temporary Target, and data.data as a
        // JSON Merge Patch (Q1b) of each record the _id names.
        updated = await socketStep(data.collection, false, mongoCollection).write(planned);
      } catch (err) {
        if (writeIntent.isIdentifierConflict(err)) {
          console.log(LOG_WS + 'dbUpdate refused: ' + err.message);
          if (reply) reply(refusedReply(socketHeldRefusal(data.data)));
          return;
        }
        if (writeIntent.isReadOnlyRecord(err)) {
          console.log(LOG_WS + 'dbUpdate refused: ' + err.message);
          if (reply) reply(refusedReply(socketReadOnlyRefusal(data.data)));
          return;
        }
        if (writeIntent.isDeletedRecord(err)) {
          console.log(LOG_WS + 'dbUpdate refused: ' + err.message);
          if (reply) reply(refusedReply(socketDeletedRefusal(data.data)));
          return;
        }
        if (failures.refusedAsUnrepresentable(err)) {
          console.log(LOG_WS + 'dbUpdate refused: ' + failures.UNREPRESENTABLE_MESSAGE);
          if (reply) reply(refusedReply(socketUnrepresentableRefusal(data.data)));
          return;
        }
        await reconcilePartialWrite(mongoCollection, data.collection, planned.match, err);
        console.error(err);
        if (reply) reply({ result: 'Unable to process update' });
        return;
      }

      // An edit of a deleted record is not applied (ID-Q3,
      // WRITE_DELETED_EDIT=ignore): answered as done, announced to no one.
      if (writeIntent.isNotWritten(updated.items[0])) {
        console.log(LOG_WS + 'dbUpdate not applied: ' + writeIntent.DELETED_RECORD_MESSAGE);
        if (reply) reply({ result: 'success' });
        return;
      }

      try {
        var results = await reachedRecords(mongoCollection, updated.updated, planned.match);
        console.log('Got results', recordForLog(results && results.length ? results[0] : null, { collection: data.collection, debug: debugLogging }));
        announceReached(data.collection, results);
      } catch (err) {
        console.error(err);
      }

      safelyNotify(function () { ctx.bus.emit('data-received'); });
      if (reply) reply({ result: 'success' });
    })();
  });

  // dbUpdateUnset message
  //  {
  //    collection: treatments
  //    _id: 'some mongo record id'
  //    data: {
  //      field_1: 1,
  //      field_2: 1
  //    }
  //  }
  register('dbUpdateUnset', function dbUpdateUnset (data, callback) {
    var reply = onceReply(callback);

    var check = checkConditions('dbUpdateUnset', data);
    if (check) {
      if (reply) reply(check);
      return;
    }
    // Logged once the write is accepted: a refusal logs its own line.
    console.log(LOG_WS + writeForLog('dbUpdateUnset', data));

    var unsetPlanned = socketStep(data.collection).plan({ op: 'update', form: 'unset', target: addressOf(data), fields: data.data });
    (async function () {
      var mongoCollection;
      var unset;
      try {
        mongoCollection = socketStore(data.collection);
        // Through the step: where API v3 serves the collection the
        // server's own times cannot be unset, and srvModified is set.
        unset = await socketStep(data.collection, false, mongoCollection).write(unsetPlanned);
      } catch (err) {
        if (writeIntent.isReadOnlyRecord(err)) {
          console.log(LOG_WS + 'dbUpdateUnset refused: ' + err.message);
          if (reply) reply(refusedReply(socketReadOnlyRefusal(data.data)));
          return;
        }
        if (writeIntent.isDeletedRecord(err)) {
          console.log(LOG_WS + 'dbUpdateUnset refused: ' + err.message);
          if (reply) reply(refusedReply(socketDeletedRefusal(data.data)));
          return;
        }
        if (failures.refusedAsUnrepresentable(err)) {
          console.log(LOG_WS + 'dbUpdateUnset refused: ' + failures.UNREPRESENTABLE_MESSAGE);
          if (reply) reply(refusedReply(socketUnrepresentableRefusal(data.data)));
          return;
        }
        await reconcilePartialWrite(mongoCollection, data.collection, unsetPlanned.match, err);
        console.error(err);
        if (reply) reply({ result: 'Unable to process update' });
        return;
      }

      if (writeIntent.isNotWritten(unset.items[0])) {
        console.log(LOG_WS + 'dbUpdateUnset not applied: ' + writeIntent.DELETED_RECORD_MESSAGE);
        if (reply) reply({ result: 'success' });
        return;
      }

      try {
        var results = await reachedRecords(mongoCollection, unset.updated, unsetPlanned.match);
        console.log('Got results', recordForLog(results && results.length ? results[0] : null, { collection: data.collection, debug: debugLogging }));
        announceReached(data.collection, results);
      } catch (err) {
        console.error(err);
      }

      safelyNotify(function () { ctx.bus.emit('data-received'); });
      if (reply) reply({ result: 'success' });
    })();
  });

  // The refusal of a dbUpdate, dbUpdateUnset or dbRemove (BF-304): one object
  // with a `result`, as every other reply to these three is. AndroidAPS 3.4
  // (NSUpdateAck.kt) casts the reply to an object outside its error handling,
  // so the list dbAdd answers with is an uncaught error there.
  function refusedReply (slot) {
    return { result: 'Refused', refused: slot.refused };
  }

  // `failed` is an outcome marker in socket batches, not a client field
  // on a validation refusal. Keep v1's existing refusal behavior intact.
  function socketTreatmentRefusal (document, problems) {
    var slot = writeValidation.refusal(document, problems);
    delete slot.failed;
    return slot;
  }

  // WRITE_IDENTIFIER=strict (ID-Q6): the same refusal slot, for any
  // collection, naming the identifier rule instead of a Temporary Target.
  function socketIdentifierRefusal (document, problems) {
    var slot = writeValidation.refusal(document, problems, 'identifier');
    delete slot.failed;
    return slot;
  }

  // identifier-held (ID-RULE1-EDIT): a dbUpdate by _id whose identifier
  // another record holds is refused, 409, with the step's one wording; nothing was written.
  function socketHeldRefusal (document) {
    var slot = writeValidation.refusal(document
      , [{ rule: 'identifier-held', field: 'identifier', message: writeIntent.IDENTIFIER_HELD_MESSAGE }]
      , 'identifier', { status: 409, message: writeIntent.IDENTIFIER_HELD_MESSAGE });
    delete slot.failed;
    return slot;
  }

  // on-deleted (ID-Q3, WRITE_DELETED_EDIT=refuse): an edit of a deleted
  // record is refused, 410; nothing was written.
  function socketDeletedRefusal (document) {
    var slot = writeValidation.refusal(document
      , [{ rule: 'on-deleted', field: 'isValid', message: writeIntent.DELETED_RECORD_MESSAGE }]
      , 'record', { status: 410, message: writeIntent.DELETED_RECORD_MESSAGE });
    delete slot.failed;
    return slot;
  }

  // read-only (BF-250): a dbAdd, dbUpdate, dbUpdateUnset or dbRemove that reaches a
  // record stored with isReadOnly (or readOnly / readonly) true is refused
  // in the same slot, 422 with API v3's wording; nothing was written.
  function socketReadOnlyRefusal (document) {
    var slot = writeValidation.refusal(document || {}
      , [{ rule: 'read-only', field: 'isReadOnly', message: writeIntent.READ_ONLY_MESSAGE }]
      , 'record', { status: 422, message: writeIntent.READ_ONLY_MESSAGE });
    delete slot.failed;
    return slot;
  }

  // WRITE_RESEND=refuse (ID-RESEND-SWITCH): a dbAdd that matches a stored
  // record by an identity is refused in the same slot, 409; nothing was
  // written.
  function socketResendRefusal (document, written) {
    var field = written && (written.key === 'identifier' || written.key === 'computed') ? 'identifier' : '_id';
    var slot = writeValidation.refusal(document
      , [{ rule: 'resend', field: field, message: writeIntent.RESEND_REFUSED_MESSAGE }]
      , 'record', { status: 409, message: writeIntent.RESEND_REFUSED_MESSAGE });
    delete slot.failed;
    return slot;
  }

  // record-identity-parity (3), multitenant: an `_id` the collection's v1
  // rule refuses (profile, device status, food, activity: not 24-hex) is
  // refused in its slot, 400, as the v1 batch opt-in refuses it
  // (lib/api/shared/batch-reply.js objectIdRefusal); nothing was written.
  function socketIdRefusal (document) {
    var slot = writeValidation.refusedSlot(document, { status: 400, message: writeIntent.ID_REFUSED_MESSAGE
      , rules: [{ rule: 'objectid-format', field: '_id' }] });
    delete slot.failed;
    return slot;
  }

  // C3(4), C4(8): a value the storage cannot hold (multitenant SQLSTATE
  // 54000, a label longer than one b-tree entry) that committed nothing is
  // refused in its slot, 400, with the REST paths' wording; nothing was
  // written. MongoDB error codes are numbers, never '54000'.
  function socketUnrepresentableRefusal (document) {
    var slot = writeValidation.refusedSlot(document, { status: 400, message: failures.UNREPRESENTABLE_MESSAGE });
    delete slot.failed;
    return slot;
  }

  // A storage error may occur after MongoDB committed the write. Avoid
  // claiming either persistence or a validation refusal until confirmed.
  function unconfirmedTreatmentWrite (document) {
    var slot = Object.assign({}, document);
    delete slot._id;
    delete slot.refused;
    slot.failed = {status: 500, message: 'Treatment write could not be confirmed'};
    return slot;
  }

  // dbAdd message
  //  {
  //    collection: treatments
  //    data: {
  //      field_1: new_value,
  //      field_2: another_value
  //    }
  //  }
  // NOTE: data.data can be a single object OR an array of objects
  // Array support added for MongoDB 5.x migration (insertOne -> handles arrays via iteration)
  register('dbAdd', function dbAdd (data, callback) {
    var reply = onceReply(callback);

    var check = checkConditions('dbAdd', data);
    if (check) {
      if (reply) reply(check);
      return;
    }
    // Logged once the write is accepted: a refusal logs its own line.
    console.log(LOG_WS + writeForLog('dbAdd', data));

    // Prepare the batch before writing. Domain refusals keep their input
    // slot, as on v1; valid items still reach the existing persistence path.
    var refusals = [];
    try {
      var documents = Array.isArray(data.data) ? data.data : [data.data];
      var preflight = data.collection === 'treatments' ? socketStep(data.collection, true) : null;
      var identifierStep = socketStep(data.collection, true);
      documents.forEach(function (document, index) {
        ctx.purifier.purifyObject(document);
        const problems = clinicalFields.normalize(document, data.collection);
        if (problems.length) {
          refusals[index] = writeValidation.refusal(document, problems, 'record');
          return;
        }
        prepareDbAddDocument(data.collection, document);
        // identifier-format (ID-Q6): an invalid identifier is removed, or,
        // under WRITE_IDENTIFIER=strict, the document keeps its slot as a
        // refusal and is not written.
        var identifierRefused = identifierStep.identifiers([document]);
        if (identifierRefused.length > 0) {
          refusals[index] = socketIdentifierRefusal(document, identifierRefused[0].problems);
          return;
        }
        if (preflight) {
          // The step's check: WRITE_VALIDATION as sent, then BF-194 (a
          // Temporary Target stored in mg/dL) on what it does not refuse.
          preflight.check([document]).forEach(function (refused) {
            refusals[index] = socketTreatmentRefusal(document, refused.problems);
          });
        }
      });
    } catch (err) {
      console.error(err);
      if (reply) reply([]);
      return;
    }

    // Handle array input: process each item sequentially
    if (Array.isArray(data.data)) {
      console.log(LOG_WS + 'dbAdd received array with ' + data.data.length + ' items');
      (async function () {
        var results = [];
        var orderedTreatments = data.collection === 'treatments' && writeValidation.mode(env) === 'reject';

        for (var processIndex = 0; processIndex < data.data.length; processIndex += 1) {
          if (refusals[processIndex]) {
            results.push(refusals[processIndex]);
            continue;
          }
          var itemData = {
            collection: data.collection,
            data: data.data[processIndex]
          };
          // Keep a pre-write copy: the write path can add server timestamps
          // before an error, but they must not appear as a confirmed write.
          var submitted = orderedTreatments ? Object.assign({}, itemData.data) : null;
          var itemResult;
          try {
            itemResult = await processSingleDbAdd(itemData);
          } catch (err) {
            if (!orderedTreatments) throw err;
            if (writeValidation.isValidationError(err)) {
              itemResult = [socketTreatmentRefusal(submitted, err.problems)];
            } else {
              console.error('Unable to confirm a socket treatment write');
            }
          }
          if (orderedTreatments) {
            if (Array.isArray(itemResult) && itemResult.length === 1 && itemResult[0] != null) {
              results.push(itemResult[0]);
            } else {
              results.push(unconfirmedTreatmentWrite(submitted));
            }
          } else if (itemResult && itemResult.length > 0) {
            results = results.concat(itemResult);
          }
        }

        if (reply) reply(results);
      })().catch(function (err) {
        console.error(err);
        if (reply) reply([]);
      });
      return;
    }

    // A socket has no HTTP status: even an entirely refused request needs
    // an explicit refusal object, rather than the ambiguous legacy [].
    if (refusals[0]) {
      if (reply) reply([refusals[0]]);
      return;
    }

    // Single object processing
    processSingleDbAdd(data)
      .then(function (result) {
        if (reply) reply(result);
      })
      .catch(function (err) {
        console.error(err);
        if (reply) reply([]);
      });
  });

  // dbAdd of a collection with no matching of its own (entries, food,
  // activity): the step applies the socket's _id form, server dates and
  // the plain insert. A record whose _id is already stored is refused
  // and answered with an empty reply; a failed _id read is answered the
  // same, logged as an error; any other storage error as before.
  async function processGenericDbAdd (data) {
    var result;
    try {
      result = await socketStep(data.collection, true).write({ op: 'create', docs: [data.data] });
    } catch (err) {
      if (writeIntent.isIdRefused(err)) {
        console.log(LOG_WS + data.collection + ' dbAdd refused: ' + err.message);
        return [socketIdRefusal(data.data)];
      }
      if (failures.refusedAsUnrepresentable(err)) {
        console.log(LOG_WS + data.collection + ' dbAdd refused: ' + failures.UNREPRESENTABLE_MESSAGE);
        return [socketUnrepresentableRefusal(data.data)];
      }
      if (err instanceof writeIntent.WriteRuleError && err.rule === 'id-form') {
        console.error(err.cause);
        return [];
      }
      if (err != null && err.message) {
        console.warn(data.collection + ' insertion error: ', err.message);
        return [];
      }
      throw err;
    }
    var written = result.items[0];
    if (writeIntent.isResendRefusal(written)) {
      return [socketResendRefusal(data.data, written)];
    }
    if (writeIntent.isReadOnlyRefusal(written)) {
      console.log(LOG_WS + data.collection + ' dbAdd refused: ' + writeIntent.READ_ONLY_MESSAGE);
      return [socketReadOnlyRefusal(data.data)];
    }
    if (written.outcome === 'refused') {
      console.warn(data.collection + ' insertion error: ', written.reason);
      return [];
    }
    // identifier first (ID-FIRST-MATCH slices 6 and 6a): a deleted record
    // the identifier names is acknowledged, with no event; a live one is
    // replaced (compat card B, extended, maintainer 2026-10-31; it was
    // merged), answered and announced as the record now stored.
    if (written.outcome === 'unchanged') {
      return [visibleWriteResult(written.record, data.data)];
    }
    if (written.outcome === 'merged' || written.outcome === 'replaced') {
      safelyNotify(function () {
        ctx.bus.emit('data-update', {
          type: data.collection
          , op: 'update'
          , changes: ctx.ddata.processRawDataForRuntime([written.stored])
        });
      });
      safelyNotify(function () { ctx.bus.emit('data-received'); });
      return [visibleWriteResult(written.record, data.data)];
    }
    var genericDoc = data.data;
    genericDoc._id = written._id;
    safelyNotify(function () {
      ctx.bus.emit('data-update', {
        type: data.collection
        , op: 'update'
        , changes: ctx.ddata.processRawDataForRuntime([genericDoc])
      });
    });
    safelyNotify(function () { ctx.bus.emit('data-received'); });
    return [genericDoc];
  }

  // What the socket logs when a matched dbAdd's insert fails, as it did.
  var insertionErrorLog = {
    treatments: function (message) { console.log('treatments data insertion error: ', message); }
    , devicestatus: function (message) { console.log('devicestatus insertion error: ', message); }
    , profile: function (message) { console.warn('profile insertion error: ', message); }
  };

  // dbAdd of treatments, devicestatus and profile, through the step
  // (WC-STEP-PATCH slice 6): the socket's _id form, the exact match, for
  // treatments the +-2 s similar match, else an insert. Answered from the
  // item: an exact match of a treatment or status with the stored record
  // and no event; a similar match with the moved record and data-received
  // only; a merged profile or a new record with what was written,
  // data-update (a merged profile: the record as merged) and data-received. A storage error under a rule is
  // answered as it was: a late WRITE_VALIDATION refusal (similar match) in
  // its slot, anything else with an empty reply; an error with no message
  // from the insert, or one in building a query, is thrown.
  async function processSingleDbAdd (data) {
    if (dedupedOnAdd.indexOf(data.collection) === -1) return processGenericDbAdd(data);

    var result;
    try {
      result = await socketStep(data.collection, true).write({ op: 'create', docs: [data.data] });
    } catch (err) {
      if (writeIntent.isIdRefused(err)) {
        console.log(LOG_WS + data.collection + ' dbAdd refused: ' + err.message);
        return [socketIdRefusal(data.data)];
      }
      if (failures.refusedAsUnrepresentable(err)) {
        console.log(LOG_WS + data.collection + ' dbAdd refused: ' + failures.UNREPRESENTABLE_MESSAGE);
        return [socketUnrepresentableRefusal(data.data)];
      }
      if (!(err instanceof writeIntent.WriteRuleError)) throw err;
      var cause = err.cause;
      if (err.rule === 'insert') {
        if (cause != null && cause.message) {
          insertionErrorLog[data.collection](cause.message);
          return [];
        }
        throw cause;
      }
      if (err.rule === 'similar-match' && writeValidation.isValidationError(cause)) {
        // A valid upload can match an invalid stored target, or lose a
        // validation race. Keep this late refusal in the same reply slot
        // as preflight refusals, for both single objects and batches.
        return [socketTreatmentRefusal(data.data, cause.problems)];
      }
      if (err.rule === 'exact-match' && data.collection === 'profile') {
        console.warn('profile dedup lookup error: ', cause && cause.message ? cause.message : cause);
        return [];
      }
      console.error(cause);
      return [];
    }

    var written = result.items[0];
    if (writeIntent.isResendRefusal(written)) {
      return [socketResendRefusal(data.data, written)];
    }
    if (writeIntent.isReadOnlyRefusal(written)) {
      console.log(LOG_WS + data.collection + ' dbAdd refused: ' + writeIntent.READ_ONLY_MESSAGE);
      return [socketReadOnlyRefusal(data.data)];
    }
    if (written.outcome === 'unchanged') {
      return [visibleWriteResult(written.record, data.data)];
    }
    // A similar match (treatments) moved the stored record's time.
    if (written.outcome === 'merged' && written.stored === undefined) {
      safelyNotify(function () { ctx.bus.emit('data-received'); });
      return [visibleWriteResult(written.record, data.data)];
    }
    // A new record, or a profile merged into the stored one (merge on
    // match, ID-Q8: answered with the document as written, as a replace
    // answered it, and announced as the record now stored).
    var doc = written.record || data.data;
    if (written.outcome === 'inserted') doc._id = written._id;
    var announced = written.stored || doc;
    safelyNotify(function () {
      ctx.bus.emit('data-update', {
        type: data.collection
        , op: 'update'
        , changes: ctx.ddata.processRawDataForRuntime([announced])
      });
    });
    safelyNotify(function () { ctx.bus.emit('data-received'); });
    return [doc];
  }

  // dbRemove message
  //  {
  //    collection: treatments
  //    _id: 'some mongo record id'
  //  }
  register('dbRemove', function dbRemove (data, callback) {
    var reply = onceReply(callback);

    var check = checkConditions('dbRemove', data);
    if (check) {
      if (reply) reply(check);
      return;
    }
    // Logged once the write is accepted: a refusal logs its own line.
    console.log(LOG_WS + writeForLog('dbRemove', data));

    // Through the step: every stored form of an ObjectId or 24-hex _id,
    // one plain match otherwise (the step's socket _id match); stat is the interface's reply.
    (async function () {
      var stat;
      var removed;
      try {
        var written = await socketStep(data.collection).write({ op: 'delete', target: addressOf(data) });
        stat = written.adapter;
        removed = written.removed;
      } catch (err) {
        if (writeIntent.isReadOnlyRecord(err)) {
          console.log(LOG_WS + 'dbRemove refused: ' + err.message);
          if (reply) reply(refusedReply(socketReadOnlyRefusal({})));
          return;
        }
        console.error(err);
        if (reply) reply({ result: 'Unable to process removal' });
        return;
      }

      // Removed by identifier: the _ids the step read and removed, as a
      // list (the cache takes one); none removed, no remove at all, so a
      // cache is never dropped for it.
      // null: the step could not name what it removed (over its resolve
      // cap), so the collection's cache reloads; [ ]: it removed none.
      if (removed === null) {
        safelyNotify(function () {
          ctx.bus.emit('data-update', { type: data.collection, op: 'remove', count: stat.deletedCount, changes: null });
        });
      } else if (removed === undefined || removed.length > 0) {
        safelyNotify(function () {
          ctx.bus.emit('data-update', {
            type: data.collection
            , op: 'remove'
            , count: stat.deletedCount
            , changes: removed === undefined ? idForms.cacheRemoval(data._id, stat.deletedCount)
              : removed.map(function (id) { return id instanceof ObjectID ? id.toHexString() : id; })
          });
        });
      }
      safelyNotify(function () { ctx.bus.emit('data-received'); });
      if (reply) reply({ result: 'success' });
    })();
  });

  // Optional authority refresh before each write (a human session re-reads its
  // current authority). No hook, or a hook returning nothing, keeps the write
  // synchronous; a rejected refresh answers 'Not authorized' and writes nothing.
  if (beforeWrite) {
    for (const event of Object.keys(handlers)) {
      const run = handlers[event];
      handlers[event] = function refreshedWrite (...args) {
        const pending = beforeWrite();
        if (!pending) return run(...args);
        const reply = onceReply(args.at(-1));
        return pending.then(() => run(...args), () => { if (reply) reply({ result: 'Not authorized' }); });
      };
    }
  }
  return Object.freeze(handlers);
}

module.exports = { createHandlers, isDocument, onceReply };
