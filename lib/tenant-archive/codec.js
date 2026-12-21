'use strict';

// The archive's compression codec: node:zlib zstd, no external binary
// (coordinator ruling 2026-11-27). Streams keep Node backpressure.
const fs = require('node:fs');
const zlib = require('node:zlib');
const { once } = require('node:events');

if (typeof zlib.createZstdCompress !== 'function') throw new Error('The tenant archive requires node:zlib zstd');
const LEVEL = 3;

// A row sink: write(text) waits for drain; end() resolves to { rows, bytes } after the file is closed.
function writer (file, { level = LEVEL } = {}) {
  const out = fs.createWriteStream(file, { mode: 0o600 });
  const zstd = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: level } });
  zstd.pipe(out);
  let rows = 0, failure = null;
  zstd.on('error', error => { failure = failure || error; });
  out.on('error', error => { failure = failure || error; });
  return {
    async write (text) {
      if (failure) throw failure;
      rows++;
      if (!zstd.write(text)) await once(zstd, 'drain');
    },
    async end () {
      if (failure) throw failure;
      zstd.end();
      await once(out, 'close');
      if (failure) throw failure;
      return { rows, bytes: fs.statSync(file).size };
    }
  };
}

function reader (file) {
  return fs.createReadStream(file).pipe(zlib.createZstdDecompress());
}

module.exports = { writer, reader, LEVEL };
