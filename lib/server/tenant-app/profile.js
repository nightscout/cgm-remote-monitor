'use strict';

const collectionIntent = require('../../storage/postgres-collection-intent');
const dateTools = require('../../api3/shared/dateTools');
const errors = require('./profile-food-errors');

// Trusted constructor options; startDate remains a legacy profile concern.
module.exports = function profile ({ connection, table = 'profile', bus, env, source = 'v3', naturalOrder = false } = {}) {
  if (naturalOrder !== false && (naturalOrder !== true || source !== 'socket')) throw new TypeError('Profile natural order requires explicit socket selection');
  const step = collectionIntent({ connection, table, logical: 'profile', bus, env, source, naturalOrder });
  return {
    ...errors(step, { v1: source === 'v1/internal', queryErrors: true }),
    fallbackGetDate (doc) {
      const m = dateTools.parseToMoment(doc.created_at);
      return m && m.isValid() ? m.toDate() : null;
    },
    fallbackDateField: 'created_at',
    dedupFallbackFields: ['created_at']
  };
};
