'use strict';

// Only regex searches use this list. Nightscout also stores open-ended
// uploader documents, so sites can name additional exact, dotted paths.
const common = ['identifier', 'app', 'device', 'created_at', 'dateString', 'subject', 'modifiedBy', 'notes'];
const fields = {
  entries: ['type', 'direction', 'units', 'sensor', 'transmitterId'],
  treatments: ['eventType', 'enteredBy', 'profile', 'reason', 'glucoseType', 'units',
    'foodType', 'insulinType', 'pumpType', 'pumpSerial', 'carbType', 'glucoseUnits'],
  food: ['name', 'category', 'subcategory', 'unit', 'type', 'brand'],
  profile: ['defaultProfile', 'startDate', 'units', 'timezone'],
  devicestatus: ['uploader.name', 'pump.status.status', 'loop.name', 'loop.version',
    'openaps.suggested.reason', 'openaps.enacted.reason'],
  settings: ['name']
};

function regexFields (collection, extra) {
  const allowed = new Set([...common, ...fields[collection]]);
  if (typeof extra === 'string') {
    const prefix = collection + '.';
    for (const path of extra.split(',').map(item => item.trim())) {
      if (!path.startsWith(prefix)) continue;
      const field = path.slice(prefix.length);
      const parts = field.split('.');
      if (parts.every(part => /^[a-zA-Z0-9_-]+$/.test(part) &&
        !['__proto__', 'prototype', 'constructor'].includes(part))) allowed.add(field);
    }
  }
  return allowed;
}

module.exports = regexFields;
