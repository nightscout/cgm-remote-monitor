'use strict';

const readContract = require('../../../storage/read-contract');

const idForms = require('../../../server/object-id-forms');
const safeRegex = require('../../../server/safe-regex');


/**
 * Normalize document (make it mongoDB independent)
 * @param {Object} doc - document loaded from mongoDB
 */
function normalizeDoc (doc) {
  if (!doc.identifier && doc._id != null) {
    const identifier = readContract.identifier(doc._id);
    // An unaddressable legacy id stays visible for diagnosis; do not invent a
    // string identity that a later lookup could never match.
    if (identifier === undefined) return;
    doc.identifier = identifier;
  }

  delete doc._id;
}


/**
 * Parse filter definition array into mongoDB filtering object
 * @param {any} filterDef
 * @param {string} logicalOperator
 * @param {bool} onlyValid
 */
function parseFilter (filterDef, logicalOperator, onlyValid) {
  let filter = { };

  if (!filterDef)
    return filter;

  if (!Array.isArray(filterDef)) {
    return filterDef;
  }

  let clauses = [];

  for (const itemDef of filterDef) {
    if (!Object.prototype.hasOwnProperty.call(filter, itemDef.field)) {
      filter[itemDef.field] = {};
    }

    switch (itemDef.operator) {
      case 'eq':
        filter[itemDef.field]['$eq'] = itemDef.value;
        break;

      case 'ne':
        filter[itemDef.field]['$ne'] = itemDef.value;
        break;

      case 'gt':
        filter[itemDef.field]['$gt'] = itemDef.value;
        break;

      case 'gte':
        filter[itemDef.field]['$gte'] = itemDef.value;
        break;

      case 'lt':
        filter[itemDef.field]['$lt'] = itemDef.value;
        break;

      case 'lte':
        filter[itemDef.field]['$lte'] = itemDef.value;
        break;

      case 'in':
        filter[itemDef.field]['$in'] = itemDef.value.toString().split('|');
        break;

      case 'nin':
        filter[itemDef.field]['$nin'] = itemDef.value.toString().split('|');
        break;

      case 're':
        safeRegex.validate(itemDef.value.toString());
        filter[itemDef.field]['$regex'] = itemDef.value.toString();
        break;

      default:
        throw new Error('Unsupported or missing filter operator ' + itemDef.operator);
    }

    if (logicalOperator === 'or') {
      clauses.push(filter);
      filter = { };
    }
  }

  if (logicalOperator === 'or') {
    filter = { $or: clauses };
  }

  if (onlyValid) {
    filter.isValid = { $ne: false };
  }

  return filter;
}


/**
 * Create query filter for single document with identifier fallback
 * @param {string} identifier
 */
function filterForOne (identifier) {

  const filterOpts = [ { identifier: { $eq: identifier } } ];

  // fallback to "identifier = _id". APIv1 may have stored the _id as the
  // 24-hex string rather than the ObjectId it names; match either, each
  // with literal equality.
  if (idForms.isHexId(identifier)) {
    idForms.idForms(identifier).forEach(function (form) {
      filterOpts.push({ _id: { $eq: form } });
    });
  } else if (typeof identifier === 'string') {
    // A v1 record whose _id is a string that is not 24-hex (a UUID stored by
    // treatments or entries up to 15.0.6, or a custom id kept by the
    // websocket) is listed with identifier = that _id; address it by it.
    filterOpts.push({ _id: { $eq: identifier } });
  }

  return { $or: filterOpts };
}


/**
 * The stored identifiers normalizeDoc (`!doc.identifier`) replaces by the
 * _id: the falsy ones. MongoDB's null match also includes an absent field,
 * and 0 matches -0 and every numeric zero. Arrays are excluded, since $in
 * also matches their elements but normalizeDoc keeps them, and so is
 * Decimal128, which the driver returns as a (truthy) object that normalizeDoc
 * keeps too.
 */
function emptyIdentifier () {
  return {
    $in: [null, '', 0, false, NaN],
    $not: { $type: ['array', 'decimal'] }
  };
}


/**
 * Clauses for the records a read lists with identifier = this id: those
 * without an identifier of their own (see emptyIdentifier) whose _id is the
 * id, a 24-hex id in either stored form, any other string exactly.
 * @param {string} identifier
 */
function shownIdClauses (identifier) {
  if (idForms.isHexId(identifier)) {
    return idForms.idForms(identifier).map(function (form) {
      return { identifier: emptyIdentifier(), _id: { $eq: form } };
    });
  }
  if (typeof identifier === 'string') {
    return [ { identifier: emptyIdentifier(), _id: { $eq: identifier } } ];
  }
  return [];
}


/**
 * Create query filter for every stored form of the document addressed by
 * identifier: the documents with that identifier, and records whose stored
 * identifier normalizeDoc replaces by the _id (absent, null, "", 0, false or
 * NaN) whose _id is the identifier in any form (a record stored twice, once
 * with the 24-hex string and once with the ObjectId it names). A record with
 * its own identifier (any value normalizeDoc keeps, arrays included) is
 * addressed by it, so it is not matched by its _id here, even when its _id
 * equals this identifier.
 * @param {string} identifier
 */
function filterForEveryForm (identifier) {

  return { $or: [ { identifier: { $eq: identifier } } ].concat(shownIdClauses(identifier)) };
}


/**
 * The fallback deduplication clause: a record with no identifier whose
 * dedupFallbackFields all equal the document's, or null when the document
 * lacks one of them (or there are none).
 * @param {Object} doc - document to check its existence in the storage
 * @param {Array} dedupFallbackFields - fields that all need to be matched to identify document via fallback deduplication
 * @returns {Object|null}
 */
function fallbackClause (doc, dedupFallbackFields) {

  if (doc && Object.keys(doc).length > 0 && Array.isArray(dedupFallbackFields) && dedupFallbackFields.length > 0) {
    let dedupFilterItems = [];

    dedupFallbackFields.forEach(function addDedupField (field) {

      if (doc[field] !== undefined) {

        let dedupFilterItem = { };
        // `$eq` makes object-shaped client values literal data rather than a
        // nested query operator such as {$ne: null}.
        dedupFilterItem[field] = { $eq: doc[field] };
        dedupFilterItems.push(dedupFilterItem);
      }
    });

    if (dedupFilterItems.length === dedupFallbackFields.length) { // all dedup fields are present

      dedupFilterItems.push({ identifier: { $exists: false } }); // force not existing identifier for fallback deduplication
      return { $and: dedupFilterItems };
    }
  }
  return null;
}


/**
 * Create query filter to check whether the document already exists in the storage.
 * This function resolves eventual fallback deduplication. API v3 create's
 * identifying read is the write step's (lib/storage/write-intent.js), built
 * from the same clauses (shownIdClauses, fallbackClause).
 * @param {string} identifier - identifier of document to check its existence in the storage
 * @param {Object} doc - document to check its existence in the storage
 * @param {Array} dedupFallbackFields - fields that all need to be matched to identify document via fallback deduplication
 * @returns {Object} - query filter for mongo or null in case of no identifying possibility
 */
function identifyingFilter (identifier, doc, dedupFallbackFields) {

  const filterItems = [];

  if (identifier) {
    // standard identifier field (APIv3)
    filterItems.push({ identifier: { $eq: identifier } });

    // fallback to "identifier = _id" (APIv1), for the records a read shows
    // with this identifier: no identifier of their own (absent, null, "", 0
    // or false), with the _id stored either as the ObjectId or as the 24-hex
    // string, or as another string. The same records a DELETE reaches.
    filterItems.push.apply(filterItems, shownIdClauses(identifier));
  }
  // let's deal with eventual fallback deduplication
  const fallback = fallbackClause(doc, dedupFallbackFields);
  if (fallback) filterItems.push(fallback);

  if (filterItems.length > 0)
    return { $or: filterItems };
  else
    return null; // we don't have any filtering rule to identify the document in the storage
}


module.exports = {
  normalizeDoc,
  parseFilter,
  filterForOne,
  filterForEveryForm,
  identifyingFilter,
  shownIdClauses,
  fallbackClause
};
