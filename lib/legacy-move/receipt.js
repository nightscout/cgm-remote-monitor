'use strict';

// The receipt (shared contract 1 of the legacy move lanes, fixed by the lane
// brief): every migration verb and tool prints, and every internal HTTP
// operation returns, exactly one JSON object
//   { verb, tenant, ok, before, after, checked: [{ name, ok, detail }], next, at }
// before/after are state names, or null for a read-only verb or tool. A cohort
// operation returns one receipt with tenant null and one checked row per tenant.
const KEYS = Object.freeze(['verb', 'tenant', 'ok', 'before', 'after', 'checked', 'next', 'at']);

// detail is stored as given: a string, or any JSON value a tool returned
// (the comparator's per-collection, per-day differences).
function check (name, ok, detail = '') {
  return Object.freeze({ name: String(name), ok: ok === true, detail: detail === undefined || detail === null ? '' : detail });
}

function receipt ({ verb, tenant = null, ok, before = null, after = null, checked = [], next = null, at }) {
  return { verb, tenant, ok: ok === true, before, after, checked: checked.map(row => check(row.name, row.ok, row.detail)), next, at: new Date(at).toISOString() };
}

// A receipt from a tool (loader, comparator) is accepted only in this shape;
// anything else is not evidence.
function valid (value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && KEYS.every(key => Object.hasOwn(value, key)) &&
    typeof value.verb === 'string' && typeof value.ok === 'boolean' && Array.isArray(value.checked) &&
    value.checked.every(row => row && typeof row.name === 'string' && typeof row.ok === 'boolean') &&
    typeof value.at === 'string' && Number.isFinite(Date.parse(value.at));
}

module.exports = { KEYS, check, receipt, valid };
