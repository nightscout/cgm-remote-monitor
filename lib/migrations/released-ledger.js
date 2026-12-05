'use strict';

// The released ledger: names and checksums of the migrations an operator can
// have installed, per catalogue file (migrations/released/<baseline>.json).
// Once a migration is released it is a literal: its `up` is what the checksum
// says, and no builder in the code renders it again. A later catalogue change
// is a new forward migration (forward-migrations-from-first-tenant). Before the
// first baseline exists the directory holds no ledger and nothing is frozen.
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', '..', 'migrations', 'released');
const CANDIDATES = path.join(__dirname, '..', '..', 'migrations', 'candidates');
let cached;

function parse (value) {
  if (!value || value.version !== 1 || typeof value.baseline !== 'string' || !value.catalogues || typeof value.catalogues !== 'object') {
    throw new TypeError('released ledger needs version 1, a baseline name and catalogues');
  }
  const pairs = new Set();
  for (const [file, list] of Object.entries(value.catalogues)) {
    if (!Array.isArray(list) || !list.length) throw new TypeError('released ledger entry is empty: ' + file);
    for (const entry of list) {
      if (!entry || !/^\d{4}_[a-z0-9_]+$/.test(entry.name) || !/^[a-f0-9]{64}$/.test(entry.checksum)) {
        throw new TypeError('released ledger entry needs a name and a checksum: ' + file);
      }
      pairs.add(entry.name + ':' + entry.checksum);
    }
  }
  return Object.freeze({ baseline: value.baseline, catalogues: value.catalogues, pairs });
}

// The newest ledger file by name, or null when none was released yet.
function load (dir = DIR) {
  if (dir === DIR && cached !== undefined) return cached;
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const result = names.length ? parse(JSON.parse(fs.readFileSync(path.join(dir, names[names.length - 1]), 'utf8'))) : null;
  if (dir === DIR) cached = result;
  return result;
}

const isReleased = (ledger, name, checksum) => !!ledger && ledger.pairs.has(name + ':' + checksum);

// Ledger entries for each candidate file, taken from the files as they are now.
function snapshot (baseline, files = fs.readdirSync(CANDIDATES).filter(n => n.endsWith('.json')).sort(), dir = CANDIDATES) {
  const catalogues = {};
  for (const file of files) {
    const migrations = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')).migrations;
    catalogues[file] = migrations.map(m => ({ name: m.name, checksum: m.checksum }));
  }
  return { version: 1, baseline, catalogues };
}

// Problems keeping `released` from being a prefix of `current`
// ({ file: [{ name, checksum }] }); an empty list means it is.
function prefixProblems (released, current) {
  const problems = [];
  for (const [file, list] of Object.entries(released.catalogues)) {
    const now = current[file];
    if (!now) { problems.push(file + ': catalogue removed'); continue; }
    list.forEach((entry, i) => {
      const other = now[i];
      if (!other || other.name !== entry.name) problems.push(file + ': released ' + entry.name + ' is not at position ' + i);
      else if (other.checksum !== entry.checksum) problems.push(file + ': released ' + entry.name + ' changed its checksum');
    });
  }
  return problems;
}

module.exports = { DIR, parse, load, isReleased, snapshot, prefixProblems };
