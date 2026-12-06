'use strict';

// A tenant's label keys as the api holds them (R5-Q A3). A label key is the integer
// intern_storage_label issued for (kind, text); a restore or a delete-and-recommission re-issues
// them, so the map belongs to one lifecycle generation and is dropped when that moves.
// Entries are filled only after the transaction that issued them commits, so a rolled-back intern
// is never remembered.
// Labels are client-supplied, so the map is bounded: past LIMIT it starts again empty. A label
// that is not held is interned again by the database, which returns the same key (review S4).
//
// The reader holds no tenant. `home` returns the object that keeps the bound tenant's map (the
// api: its registry record, read through the tenant scope); without one the reader keeps a single
// map of its own, for one tenant.
const LIMIT = 1000;
function create ({ generation, home } = {}) {
  if (typeof generation !== 'function') throw new TypeError('Label keys require the tenant generation reader');
  if (home !== undefined && typeof home !== 'function') throw new TypeError('Label keys require a tenant home reader');
  const own = {};
  return {
    // The map for the generation the request runs in, or null when it cannot be read (the caller then asks the database).
    view () {
      let current, kept;
      try { kept = home ? home() : own; current = generation(); } catch { return null; }
      if (!kept || typeof kept !== 'object' || typeof current !== 'string' || !current) return null;
      if (!kept.labelKeys || kept.labelKeys.generation !== current) kept.labelKeys = { generation: current, tenantKey: false, labels: new Map(), home: kept };
      return kept.labelKeys;
    },
    // Applied after commit and only into the map the write read from: a generation change replaced it.
    remember (view, ids) {
      if (view.home.labelKeys !== view) return;
      view.tenantKey = true;
      if (view.labels.size + ids.size > LIMIT) view.labels.clear();
      for (const [text, id] of ids) if (view.labels.size < LIMIT) view.labels.set(text, id);
    }
  };
}

module.exports = { create, LIMIT };
