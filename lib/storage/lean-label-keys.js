'use strict';

// One tenant's label keys as the api's per-tenant service holds them (R5-Q A3). A label key is
// the integer intern_storage_label issued for (kind, text); a restore or a delete-and-recommission
// re-issues them, so the map belongs to one lifecycle generation and is dropped when that moves.
// Entries are filled only after the transaction that issued them commits, so a rolled-back intern
// is never remembered.
// Labels are client-supplied, so the map is bounded: past LIMIT it starts again empty. A label
// that is not held is interned again by the database, which returns the same key (review S4).
const LIMIT = 1000;
function create ({ generation } = {}) {
  if (typeof generation !== 'function') throw new TypeError('Label keys require the tenant generation reader');
  let held = null;
  return {
    // The map for the generation the request runs in, or null when it cannot be read (the caller then asks the database).
    view () {
      let current;
      try { current = generation(); } catch { return null; }
      if (typeof current !== 'string' || !current) return null;
      if (!held || held.generation !== current) held = { generation: current, tenantKey: false, labels: new Map() };
      return held;
    },
    // Applied after commit and only into the map the write read from: a generation change replaced it.
    remember (view, ids) {
      if (held !== view) return;
      view.tenantKey = true;
      if (view.labels.size + ids.size > LIMIT) view.labels.clear();
      for (const [text, id] of ids) if (view.labels.size < LIMIT) view.labels.set(text, id);
    }
  };
}

module.exports = { create, LIMIT };
