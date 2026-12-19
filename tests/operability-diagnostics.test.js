'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

describe('operator diagnostics', function () {
  it('a multitenant start failure names its typed code and message, and carries no connection string or credential', function () {
    const { startupFailure } = require('../lib/cli/commands/multitenant');
    const line = startupFailure(Object.assign(new Error('connect ECONNREFUSED postgres://user:hunter2@db.internal:5432/ns password=hunter2'), { code: 'ECONNREFUSED' }));
    assert.match(line, /^preview startup failed: ECONNREFUSED: connect ECONNREFUSED/);
    assert.doesNotMatch(line, /hunter2|postgres:\/\/|db\.internal/);
    assert.equal(startupFailure(new TypeError('bad role')), 'preview startup failed: bad role');
    assert.equal(startupFailure(undefined), 'preview startup failed');
  });

  it('a socket path over the OS limit is refused with its length, the limit and the alternative', function () {
    const transport = require('../lib/server/internal-api/transport');
    const socketPath = '/' + 'a'.repeat(120) + '.sock';
    assert.throws(() => transport.client({ socketPath, maxBytes: 1024, timeoutMs: 1000 }, { id: 'x', version: 1, operations: {} }),
      error => error.code === 'SOCKET_IPC_CONFIG_REFUSED' && /126 bytes, the limit is 100/.test(error.message) &&
        /NS_SERVE_INTERNAL_HOST/.test(error.message) && !error.message.includes(socketPath));
  });

  it('localization loads from outside the application root', function () {
    const run = spawnSync(process.execPath, ['-e', "const l = require(process.argv[1] + '/lib/language')(require('fs')); l.set('fr'); l.loadLocalization(require('fs')); process.stdout.write(l.translate('Carbs'));", root],
      { cwd: os.tmpdir(), encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, 'Glucides');
  });
});
