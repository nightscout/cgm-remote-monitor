'use strict';

const fs = require('node:fs');
const path = require('node:path');

// A Vault Agent token sink: an absolute path whose contents are read again on every
// provider call, so a token the Agent renews or re-issues is used without a restart.
// It is never combined with, and never falls back to, an environment reference. Shared
// by every configuration loader that names a Vault credential source (preview tenants,
// owner credential issuance, human access signing).
function tokenFilePath (value, invalid) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > 4096 ||
      !path.isAbsolute(value) || value.endsWith('/') || value !== path.normalize(value)) {
    invalid();
  }
  return value;
}

// A token is limited to 4096 characters after trimming. Bound the raw file
// as well, allowing UTF-8 bytes and whitespace around a normal Agent token.
const MAX_TOKEN_FILE_BYTES = 20 * 1024;

function unavailable () {
  return Object.assign(new Error('Secrets provider credential unavailable'), { code: 'SECRETS_PROVIDER_UNAVAILABLE' });
}

function tokenFileReader (file) {
  return async function getToken (options = {}) {
    let token;
    try {
      options.signal?.throwIfAborted();
      // Open the configured path anew to preserve Agent rotation. Check the
      // opened handle, not a path stat vulnerable to replacement. Nonblocking
      // open prevents an accidental FIFO from holding the read open.
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- operator-validated tokenFile path
      const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_TOKEN_FILE_BYTES) throw unavailable();
        const buffer = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
        let offset = 0;
        while (offset < buffer.length) {
          options.signal?.throwIfAborted();
          const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        options.signal?.throwIfAborted();
        if (offset > MAX_TOKEN_FILE_BYTES) throw unavailable();
        token = buffer.subarray(0, offset).toString('utf8');
      } finally {
        await handle.close();
      }
    } catch {
      // Missing, nonregular, oversized, unreadable or aborted: fail closed.
      // Neither the configured path nor token contents enter diagnostics.
      throw unavailable();
    }
    token = token.trim();
    if (!token || token.length > 4096 || /\s/.test(token)) throw unavailable();
    return token;
  };
}

module.exports = { tokenFilePath, tokenFileReader };
