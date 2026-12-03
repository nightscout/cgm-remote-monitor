'use strict';

// Raw lean upsert for test seeding outside a storage port: the documents' typed columns
// replace a stored row with the same identity. Runs in the caller's tenant transaction
// (entries and treatments are lean-only, C3(3)).
const keys = require('../../lib/storage/lean-storage-keys');
const leanWrite = require('../../lib/storage/lean-clinical-write');
const codec = require('../../lib/storage/lean-clinical-codec');

// lean: { domain, namespace, storageKeysNamespace }, as the storage-port option.
async function upsertLean (connection, lean, documents) {
  const { domain } = lean;
  const write = leanWrite(connection, domain, lean);
  const columns = codec.columns[domain].map(col => col === '_id' ? 'object_id' : col);
  const data = await write.payload(documents);
  await connection.query('INSERT INTO ' + write.rows + ' (tenant,' + columns.join(',') + ') SELECT ' +
    keys.functions(lean.storageKeysNamespace).tenantKey + '(),' + columns.map(col => 'p.' + col).join(',') +
    ' FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x(v,ord) CROSS JOIN LATERAL jsonb_populate_record(NULL::' +
    write.rows + ', x.v) AS p ORDER BY x.ord ON CONFLICT (tenant,object_id) DO UPDATE SET ' +
    columns.filter(col => col !== 'object_id').map(col => col + '=excluded.' + col).join(','), [data]);
}

module.exports = { upsertLean };
