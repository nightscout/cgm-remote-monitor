'use strict';
const { writable, get } = require('svelte/store');
const reportStorage = require('./reportstorage');

// Single source of truth for the Day-to-day report's option panel. The view
// binds its controls to this store and the store persists (and initialises
// from) the shared reportStorage backend, so the presenter does not have to
// read or save plugin settings.
const options = {
  raw: reportStorage.getValue('raw')
  , predicted: reportStorage.getValue('predicted')
  , openAps: reportStorage.getValue('openAps')
  , insulin: reportStorage.getValue('insulin')
  , iob: reportStorage.getValue('iob')
  , basal: reportStorage.getValue('basal')
  , insulindistribution: reportStorage.getValue('insulindistribution')
  , carbs: reportStorage.getValue('carbs')
  , cob: reportStorage.getValue('cob')
  , food: reportStorage.getValue('food')
  , notes: reportStorage.getValue('notes')
  , bgcheck: reportStorage.getValue('bgcheck')
  , othertreatments: reportStorage.getValue('othertreatments')
  , predictedTruncate: reportStorage.getValue('predictedTruncate')
  , scale: reportStorage.getValue('scale')
  , width: reportStorage.getValue('width')
  , height: reportStorage.getValue('height')
};

const store = writable(options);

// Persist every change through the shared backend (filters to tracked keys).
store.subscribe((value) => {
  reportStorage.saveProps(value);
});

function set (key, value) {
  store.update((s) => ({ ...s, [key]: value }));
}

function snapshot () {
  return get(store);
}

module.exports = {store: store, set: set, snapshot: snapshot};
