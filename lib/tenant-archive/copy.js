'use strict';

// The one tenant-import COPY adapter (coordinator ruling 2026-11-27). The
// PostgreSQL driver has no streaming COPY of its own; pg-copy-streams (pinned)
// is used here and nowhere else in core. It:
//   - runs on the caller's checked-out client inside the caller's transaction
//     (no pool of its own);
//   - streams with Node backpressure (pipeline), never buffering a domain;
//   - propagates source, decompression, COPY and PostgreSQL errors: the caller's
//     transaction is then aborted and the caller writes no successful receipt;
//   - quotes only identifiers the caller takes from the admitted catalogue.
//
// COPY FROM is refused by PostgreSQL on tables with row-level security for
// ordinary roles, so the target is always a session-local staging table.
const { pipeline } = require('node:stream/promises');
const { from: copyFrom } = require('pg-copy-streams');

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
const quote = name => {
  if (!IDENT.test(name)) throw Object.assign(new Error('ARCHIVE_IDENTIFIER'), { code: 'ARCHIVE_IDENTIFIER' });
  return '"' + name + '"';
};

// copyInto(client, table, columns, readable) -> rows copied (the server's count).
async function copyInto (client, table, columns, readable) {
  const sql = 'COPY ' + quote(table) + ' (' + columns.map(quote).join(',') + ') FROM STDIN WITH (FORMAT csv)';
  const stream = client.query(copyFrom(sql));
  await pipeline(readable, stream);
  return stream.rowCount;
}

module.exports = { copyInto, quote };
