#!/usr/bin/env node
'use strict';

// node scripts/released-ledger.js write <baseline>   snapshot migrations/candidates into migrations/released/<baseline>.json
// node scripts/released-ledger.js check              the newest released ledger is a prefix of the current candidates
const fs = require('node:fs');
const path = require('node:path');
const ledger = require('../lib/migrations/released-ledger');

const [command, baseline] = process.argv.slice(2);
if (command === 'write' && /^[a-z0-9][a-z0-9-]*$/.test(baseline || '')) {
  const target = path.join(ledger.DIR, baseline + '.json');
  if (fs.existsSync(target)) { console.error('a released ledger is never rewritten: ' + target); process.exit(2); }
  fs.mkdirSync(ledger.DIR, { recursive: true });
  fs.writeFileSync(target, JSON.stringify(ledger.snapshot(baseline), null, 2) + '\n');
  console.log('wrote ' + target);
} else if (command === 'check') {
  const released = ledger.load();
  if (!released) { console.log('no released ledger'); process.exit(0); }
  const problems = ledger.prefixProblems(released, ledger.snapshot('current').catalogues);
  problems.forEach(p => console.error(p));
  process.exit(problems.length ? 1 : 0);
} else {
  console.error('usage: released-ledger.js write <baseline> | check');
  process.exit(2);
}
