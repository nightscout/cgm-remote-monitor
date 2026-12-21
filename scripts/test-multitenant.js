#!/usr/bin/env node

'use strict';

// The multitenant opt-in corpus is `test-tiers.js run integration,measurement
// --needs postgres,mongo,vault` (suites and their needs: tests/tiers.json
// `needs`; docs/multitenant-test-corpus.md). This alias keeps the old command
// and its --list, --only and --record options.

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const result = spawnSync(process.execPath, [path.join(__dirname, 'test-tiers.js'), 'run', 'integration,measurement',
  '--needs', 'postgres,mongo,vault', ...process.argv.slice(2)], { stdio: 'inherit' });
process.exitCode = result.status === null ? 1 : result.status;
