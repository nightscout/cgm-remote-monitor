'use strict';
const { writable, get } = require('svelte/store');
const reportStorage = require('./reportstorage');

// Single source of truth for the Week-to-week report's option panel (REPORTS-concept_DE.md,
// Abschnitt 4.2 / 9.6). The view binds its controls to this store and the store persists
// (and initialises from) the shared reportStorage backend, so the presenter does not have
// to read or save plugin settings — the same pattern as daytoday-store.js.
const options = {
  scale: reportStorage.getValue('scale')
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
