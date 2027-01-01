'use strict';

const dates = require('../../api3/generic/setup');
const names = Object.freeze(['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity', 'settings']);
const legacyNames = Object.freeze(names.filter(name => name !== 'settings'));

// Contract C4(7): a v3 search that names no sort orders by the collection's
// date field, then identifier (AndroidAPS reads documents sharing one date in
// identifier order), then _id. settings has no date field and keeps the
// shared default.
const defaultSort = field => Object.freeze({ [field]: 1, identifier: 1, _id: 1 });

function get (logical) {
  if (!names.includes(logical)) throw new TypeError('Unknown preview domain');
  return {
    logical,
    legacy: legacyNames.includes(logical),
    v3: logical !== 'activity',
    ...(logical === 'entries' ? {
      fallbackGetDate: dates.fallbackDate, fallbackDateField: 'date', dedupFallbackFields: ['date', 'type'],
      defaultSort: defaultSort('date')
    } : logical === 'settings' ? {} : {
      fallbackGetDate: dates.fallbackCreatedAt, fallbackDateField: 'created_at', defaultSort: defaultSort('created_at'),
      dedupFallbackFields: ['created_at', ...(['treatments', 'devicestatus'].includes(logical)
        ? [logical === 'treatments' ? 'eventType' : 'device'] : [])]
    })
  };
}

module.exports = Object.freeze({ names, legacyNames, get });
