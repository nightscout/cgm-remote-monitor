'use strict';

const assert = require('node:assert/strict');

// Explain exactly the statement sent by the admitted HTTP role, with the same
// parameters and tenant. The measurement counts the physical clinical scans;
// resolving a dictionary label cannot hide an extra clinical heap scan.
async function explain (connection, tenant, domain, request) {
  const query = connection.query;
  const reads = [];
  connection.query = (input, values) => {
    const sql = typeof input === 'string' ? input : input.text;
    // Converted readers select the physical rows (`"ns".<domain>_rows`); the
    // label map (lean-clinical-decode) is a dictionary read, not a clinical one.
    if (sql.includes('."' + domain + '"') || sql.includes('."' + domain + '_rows"') || sql.includes('.' + domain + '_rows')) {
      reads.push({ sql, values: values || input.values });
    }
    return query(input, values);
  };
  let reply;
  try { reply = await request(); } finally { connection.query = query; }
  assert.equal(reads.length, 1, 'expected one clinical read from the HTTP request');
  const plan = await connection.withTenant(tenant, async () =>
    (await query('EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ' + reads[0].sql,
      reads[0].values)).rows[0]['QUERY PLAN'][0].Plan);
  const walk = node => [node, ...(node.Plans || []).flatMap(walk)];
  const nodes = walk(plan);
  const scans = nodes.filter(n => n['Relation Name'] === domain + '_rows');
  assert(scans.length);
  const examined = scans.reduce((sum, n) => sum + n['Actual Loops'] * (n['Actual Rows'] +
    (n['Rows Removed by Filter'] || 0) + (n['Rows Removed by Index Recheck'] || 0)), 0);
  const indexes = nodes.filter(n => n['Index Name']?.startsWith(domain)).map(n => [n['Index Name'], n['Index Cond']]);
  console.log('LEAN_HTTP_PLAN ' + JSON.stringify({ domain, examined, indexes }));
  return { examined, indexes, reply };
}

module.exports = { explain };
