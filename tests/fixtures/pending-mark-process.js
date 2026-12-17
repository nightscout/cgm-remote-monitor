'use strict';
// An api writer's pending mark in its own process, with the api's 1 s client
// deadline (lib/server/serve/preview-api.js DATA_CONNECTION query_timeout), so
// it runs while the evaluator's event loop is blocked. Prints "ready", waits
// for the trigger file, runs the shipping mark once, prints one JSON line.
const fs = require('node:fs');
const { Client } = require('pg');
const { mark } = require('../../lib/writer-driven');
const { DATA_CONNECTION } = require('../../lib/server/serve/preview-api');

const [trigger, table, consumer, tenant, at] = process.argv.slice(2);
(async () => {
  const client = new Client({ connectionString: process.env.NS_TEST_POSTGRES_ADMIN_URI, query_timeout: DATA_CONNECTION.query_timeout });
  await client.connect();
  process.stdout.write('ready\n');
  while (!fs.existsSync(trigger)) await new Promise(resolve => setTimeout(resolve, 2));
  const started = Date.now();
  let error = null;
  try { await mark((text, values) => client.query(text, values), { table, consumer }, tenant, { source: 'clock', at: Number(at) }); }
  catch (failure) { error = failure.message; }
  process.stdout.write(JSON.stringify({ ms: Date.now() - started, error }) + '\n');
  await client.end().catch(() => {});
})().catch(error => { process.stdout.write(JSON.stringify({ ms: null, error: error.message }) + '\n'); process.exitCode = 1; });
