'use strict';

// covers: lib/pgstream/realtime-output.js
// RT4's retired names (round 4), in the format of the retired-names list
// (tests/retired-names.test.js on the PR-code branch). At S4a's integration the
// RETIRED entries below join that list and this file is deleted.
//   word: the word appears in lib/ only in the listed files (here: none).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const STORED_FRAME = 'C2(5), C2(6): realtime builds the frame from its own window read; the stored-frame read is retired (RT4)';
const RETIRED = [
  { word: "realtime-output').projection", scope: 'lib', cite: STORED_FRAME, allowIn: [] },
  { word: "realtime-output').revisions", scope: 'lib', cite: STORED_FRAME, allowIn: [] },
  { word: 'REALTIME_COMPLETED_OUTPUT_BOUND', scope: 'lib', cite: STORED_FRAME + ' (its frame bound)', allowIn: [] },
  { word: 'REALTIME_COMPLETED_OUTPUT_RESTORE_GENERATION', scope: 'lib', cite: STORED_FRAME + ' (window-read.js REALTIME_WINDOW_RESTORE_GENERATION replaces it)', allowIn: [] }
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

describe('retired names stay out of lib and migrations (RT4)', function () {
  for (const entry of RETIRED) {
    it(entry.word + ' appears only in its allowed ' + entry.scope + ' files (' + entry.cite + ')', function () {
      const hits = files.filter(f => f.startsWith(entry.scope + '/') && text.get(f).includes(entry.word));
      assert.deepEqual(hits.filter(f => !entry.allowIn.includes(f)), [], entry.word + ' outside its allowed files');
      assert.deepEqual(entry.allowIn.filter(f => !hits.includes(f)), [], 'allowed file no longer holds ' + entry.word + '; shrink the list');
    });
  }
});
