'use strict';

// A shape is a small committed site: documents for entries, treatments,
// devicestatus and profile whose times are real values at a fixed render
// anchor (years ago). Loading shifts every clinical time by the same whole
// number of 5-minute cycles, so the newest cycle lands at the moment of
// load and the data never ages in the repository. The shift is the one the
// multitenant fixture restore applies (kubernetes/fixture-files/shift.cjs).
//
// The files are rendered by tools/render-test-shape.py (synthetic, seeded,
// standard-library Python); each file's `render` field is its command. This
// module only reads and shifts them. Shapes in tests/fixtures/shapes:
//   empty            a site with no data
//   recent-gap       3 days of a CGM uploader's readings, treatments and
//                    statuses with a 6-hour hole that ended 1 hour before
//                    the load
//   days-of-history  5 uninterrupted days of a CGM uploader: a reading and a
//                    battery-only status every 5 minutes, a meal bolus and a
//                    correction bolus a day (10 treatments), one profile
//   looping-history  5 uninterrupted days of a Loop site: Loop statuses
//                    (compact), about 233 treatments a day (temp basals,
//                    boluses, carbs, overrides, site changes), two profiles
//
//   const shape = require('./support/shape');
//   const docs = shape.materialize('recent-gap');         // shifted copies
//   await shape.load(ctx, 'recent-gap');                  // insert into the test database

const fs = require('node:fs');
const path = require('node:path');

const DIR = path.resolve(__dirname, '..', 'fixtures', 'shapes');
const STEP_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// Only values within this distance of the anchor are clinical times; a
// profile's 1970 startDate or a small counter is left alone.
const NEAR_MS = 400 * DAY_MS;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
const LOGICAL = ['entries', 'treatments', 'devicestatus', 'profile'];

const cache = new Map();

function read (name) {
  if (!cache.has(name)) {
    const file = path.join(DIR, name + '.shape.json');
    if (!fs.existsSync(file)) throw new Error('No shape "' + name + '" in tests/fixtures/shapes');
    cache.set(name, JSON.parse(fs.readFileSync(file, 'utf8')));
  }
  return cache.get(name);
}

/** The whole-cycle offset (ms) that moves a shape's anchor to the latest cycle not after `now`. */
function offsetFor (shape, now) {
  return Math.floor((now - shape.anchorMs) / STEP_MS) * STEP_MS;
}

function shiftValue (value, anchor, delta) {
  if (typeof value === 'number') {
    return Math.abs(value - anchor) <= NEAR_MS ? value + delta : value;
  }
  if (typeof value === 'string' && ISO.test(value)) {
    const at = Date.parse(value);
    return Math.abs(at - anchor) <= NEAR_MS ? new Date(at + delta).toISOString() : value;
  }
  if (Array.isArray(value)) return value.map(v => shiftValue(v, anchor, delta));
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = shiftValue(value[key], anchor, delta);
    return out;
  }
  return value;
}

/**
 * Fresh copies of a shape's documents with every clinical time shifted to `now`.
 * @param {string} name a file in tests/fixtures/shapes
 * @param {{now?: number}} [options] the moment of load, Date.now() by default
 * @returns {{entries: Object[], treatments: Object[], devicestatus: Object[], profile: Object[]}}
 */
function materialize (name, options) {
  const shape = read(name);
  const now = options && options.now !== undefined ? options.now : Date.now();
  const delta = offsetFor(shape, now);
  const out = {};
  for (const logical of LOGICAL) out[logical] = shiftValue(shape.collections[logical] || [], shape.anchorMs, delta);
  return out;
}

/** The counts the shape was rendered with, for assertions that follow the shape. */
function counts (name) {
  return Object.assign({}, read(name).counts);
}

/**
 * Insert a shape into the site's collections. `ctx` is a booted context
 * (ctx.entries() and the like) or a map of logical name to collection handle.
 * Collections are not cleared first.
 * @returns {Promise<Object>} the shifted documents that were inserted
 */
async function load (ctx, name, options) {
  const docs = materialize(name, options);
  for (const logical of LOGICAL) {
    if (!docs[logical].length) continue;
    const handle = typeof ctx[logical] === 'function' ? ctx[logical]() : ctx[logical];
    await handle.insertMany(docs[logical].map(doc => Object.assign({}, doc)));
  }
  return docs;
}

module.exports = { materialize, load, counts, read, offsetFor, STEP_MS };
