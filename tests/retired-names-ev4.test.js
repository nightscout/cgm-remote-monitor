'use strict';

// covers: lib/storage/postgres-write-clock.js
// Retired names (C7(5)), lane EV4's entries, in the format of
// tests/retired-names.test.js (lane PR-code): they must not reappear in lib/
// or migrations/ of this repository (the deployment binding is not checked).
// Each entry cites the contract clause (docs/30-design/tenancy/contracts.md in
// the alignment repository) that retired it. The integrator may fold these
// entries into tests/retired-names.test.js.
//   path: the file stays absent and no file of lib/ or migrations/ names it.
//   word: the word appears in lib/ only in the listed files.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const RETIRED = [
  { path: 'lib/storage/late-stamp.js',
    cite: 'C4(5)-(6), MT-R4-LATE-STAMP: chunked batches already bound the write-clock hold; the late-stamp path is deleted' },
  { word: 'NS_CLOCK_LATE_STAMP', scope: 'lib', cite: 'C4(5)-(6), MT-R4-LATE-STAMP', allowIn: [] },
  { word: 'NS_EVAL_RESIDENT_WORKING_SET', scope: 'lib', cite: 'C8(2): the resident working set is the only path', allowIn: [] },
  { word: 'NS_EVAL_ENCODE_DELTA', scope: 'lib', cite: 'C8(2): encode delta is the only path', allowIn: [] },
  { word: 'NS_EVALUATOR_WINDOW_LEVERS', scope: 'lib', cite: 'C8(2): the window levers are the only path', allowIn: [] },
  { word: 'NS_EVAL_CANONICAL_PREPASS', scope: 'lib', cite: 'C8(2): the canonical prepass is the only path', allowIn: [] }
];

function walk (dir, out) {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = dir + '/' + entry.name;
    if (entry.isDirectory()) walk(rel, out);
    else out.push(rel);
  }
  return out;
}
const files = [].concat(walk('lib', []), walk('migrations', []));
const text = new Map(files.map(f => [f, fs.readFileSync(path.join(ROOT, f), 'utf8')]));

describe('retired names stay out of lib and migrations (EV4)', function () {
  for (const entry of RETIRED) {
    if (entry.path) {
      it(entry.path + ' stays absent (' + entry.cite + ')', function () {
        assert.equal(fs.existsSync(path.join(ROOT, entry.path)), false, entry.path + ' exists again');
        const name = path.basename(entry.path, '.js');
        const hits = files.filter(f => text.get(f).includes(name));
        assert.deepEqual(hits, [], name + ' is named again (' + entry.cite + ')');
      });
    } else {
      it(entry.word + ' appears only in its allowed ' + entry.scope + ' files (' + entry.cite + ')', function () {
        const hits = files.filter(f => f.startsWith(entry.scope + '/') && text.get(f).includes(entry.word));
        assert.deepEqual(hits.filter(f => !entry.allowIn.includes(f)), [], entry.word + ' outside its allowed files');
        assert.deepEqual(entry.allowIn.filter(f => !hits.includes(f)), [], 'allowed file no longer holds ' + entry.word + '; shrink the list');
      });
    }
  }
});
