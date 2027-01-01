'use strict';

// The selector a treatment write is matched by when it carries no
// `identifier` and no `_id` (BF-121, issue #8185).
//
// It starts from created_at + eventType, which on its own lets two entries
// recorded at the same time with the same type replace each other. Two rules
// are added:
//
// - Client identity. A client that tells its records apart sends one of
//   CLIENT_IDS (Loop `syncIdentifier`, Trio `id`, xDrip+ `uuid`, NSClient
//   `NSCLIENT_ID`). Each one the write carries must equal the stored value, so
//   a re-send with the same identity still updates its record in place and an
//   entry with another identity is kept beside it. A write that carries none
//   matches only a record that has none, and no `identifier` either, so it
//   cannot replace a Loop, Trio or API v3 record.
// - Amounts (`withAmounts`). For a write with no client identity, `carbs` and
//   `insulin` must also be equal: an identical re-send still matches, and a
//   different amount at the same time is a second entry. Used by the API v1
//   storage only; the socket's dbAdd does not use it (see websocket.js).
//
// The client identity rule alone (`identityQuery`) is also part of the
// socket's "similar" match (BF-209), so a record with another identity
// within its window is not taken for this one. There, with `{ identifier:
// true }`, a write that carries an `identifier` matches only a record with the
// same `identifier`: the socket's exact match never matches such a write, so
// the similar match is what recognises its re-send.
//
// Values are compared as given: the API v1 storage calls this after
// prepareData, which makes carbs and insulin numbers and drops them when zero.
//
// The client-id fields are the storage backend's write rule
// (storagePorts.rules.clientIds, lib/storage/ports.js): a caller passes them as
// options.clientIds, and CLIENT_IDS is the list when it passes none.

var CLIENT_IDS = Object.freeze(['syncIdentifier', 'id', 'uuid', 'NSCLIENT_ID']);
var AMOUNTS = ['carbs', 'insulin'];

function clientIdsOf (options) {
  return (options && options.clientIds) || CLIENT_IDS;
}

// AAPS can omit the other component or send zero as a placeholder. Keep
// the order stable: the component names form part of the persisted UUID.
const MEAL_FIELDS = ['insulin', 'carbs'];
const EMPTY_AMOUNT = [null, '', 0, '0', false];

function mealComponents (doc) {
  return MEAL_FIELDS.filter(field => doc[field] !== undefined && !EMPTY_AMOUNT.includes(doc[field]));
}

// Older keys (v15's generated UUID and v1's timestamp) do not distinguish
// components. Match their presence without tying an edit to its old amount.
function mealComponentQuery (doc) {
  const components = mealComponents(doc);
  const query = {};
  for (const field of MEAL_FIELDS) {
    query[field] = components.includes(field) ? { $nin: EMPTY_AMOUNT } : { $in: EMPTY_AMOUNT };
  }
  return query;
}

// Break a tie only for an unchanged retry. A correction gives no evidence
// about which of several same-time meals the uploader meant to change.
function mealRetryQuery (doc, options) {
  const clientIds = clientIdsOf(options);
  const amounts = mealComponents(doc);
  if (!amounts.length) return null;
  const query = mealComponentQuery(doc);
  for (const field of amounts) {
    if (!Number.isFinite(doc[field])) return null;
    query[field] = { $eq: doc[field], $not: { $type: 'array' } };
  }
  for (const field of clientIds.concat(['device', 'app', 'pumpId', 'pumpType', 'pumpSerial'])) {
    const value = doc[field];
    if (present(value) && typeof value !== 'string' && !Number.isFinite(value)) return null;
    // An explicit client identity must agree. Older careportal rows can
    // lack app, device and pump metadata, but conflicting values rule them out.
    const allowed = clientIds.includes(field) && present(value) ? [] : [null, ''];
    if (present(value)) allowed.push(value);
    query[field] = { $in: allowed, $not: { $type: 'array' } };
  }
  return query;
}

function literal (value) {
  return { $eq: value };
}

function present (value) {
  return value !== undefined && value !== null && value !== '';
}

function clientIdentities (obj, clientIds) {
  return clientIds.filter(function (field) {
    return present(obj[field]);
  });
}

// The client identity part of the selector: each identity the write carries
// must be equal, and a write that carries none matches only a record that has
// none (and no `identifier`). With options.identifier, an `identifier` the
// write carries decides instead: only a record with the same one matches; and
// a write that carries none also matches a record whose `identifier` is
// options.computedIdentifier (BF-225).
function identityQuery (obj, options) {
  var query = {};
  if (options && options.identifier && present(obj.identifier)) {
    query.identifier = literal(obj.identifier);
    return query;
  }
  var clientIds = clientIdsOf(options);
  var identities = clientIdentities(obj, clientIds);
  if (identities.length > 0) {
    identities.forEach(function (field) {
      query[field] = literal(obj[field]);
    });
    return query;
  }
  clientIds.concat(['identifier']).forEach(function (field) {
    // Match the same empty forms present() recognises. Exclude arrays:
    // MongoDB's $in would otherwise match a genuine identity beside ''/null.
    query[field] = { $in: [null, ''], $not: { $type: 'array' } };
  });
  // BF-225: with options.computedIdentifier (the socket's similar match), a
  // record whose `identifier` is that value also matches: it is the one API
  // v3 computed for this same body, so the write is that record's re-send.
  if (options && options.identifier && present(options.computedIdentifier)) {
    query.identifier.$in.push(options.computedIdentifier);
    // Only the anonymous socket path can match a server-generated ID.
    // A v15 combined meal must not swallow a separate component.
    if (options.legacyMealIdentifier) {
      query.$or = [
        { identifier: query.identifier },
        { identifier: literal(options.legacyMealIdentifier), ...mealComponentQuery(obj) }
      ];
      delete query.identifier;
    }
  }
  return query;
}

function fallbackQuery (obj, createdAt, options) {
  var query = Object.assign({
    created_at: literal(createdAt)
    , eventType: literal(obj.eventType)
  }, identityQuery(obj, { clientIds: clientIdsOf(options) }));
  if (clientIdentities(obj, clientIdsOf(options)).length > 0) {
    return query;
  }
  if (options && options.withAmounts) {
    AMOUNTS.forEach(function (field) {
      query[field] = literal(present(obj[field]) ? obj[field] : null);
    });
  }
  return query;
}

module.exports = {
  CLIENT_IDS: CLIENT_IDS
  , mealComponents: mealComponents
  , mealComponentQuery: mealComponentQuery
  , mealRetryQuery: mealRetryQuery
  , AMOUNTS: AMOUNTS
  , fallbackQuery: fallbackQuery
  , identityQuery: identityQuery
};
