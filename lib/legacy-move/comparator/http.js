'use strict';

// The comparator as internal HTTP operations (roadmap 4.4a: every migration
// verb is an internal HTTP operation first; the CLI is a client of the same
// function). The router is mounted by the role that serves the migration
// controller, on its private serve.internal listener
// (internal-listener-ory-pattern), which trusts its network and has no
// authentication of its own; this router adds none.
//
//   POST <mount>/compare  { tenant, legacy, multitenant, host, window: "<from>/<to>",
//                           collections?, pageSize? }
//   POST <mount>/repair   the same
//
// The fields are the command's flags (lib/cli/commands/compare.js) except
// --out: an output directory is the operator's, never a request field, so a
// request that names one is refused (COMPARE_OUT) and no path from a body
// reaches the filesystem or the loader's arguments. The answer
// is always the receipt (brief, shared contract 1): 200 when the comparison
// ran (ok tells clean from differing), 400 for arguments it refused.
// Credentials come from this process's environment, as for the command, or
// from `envFor(body)` when the mounting role supplies one per tenant.
const express = require('express');
const comparator = require('./index');

// Not an absolute path, so validation refuses it as COMPARE_OUT.
const REQUEST_OUT_REFUSED = '';

function createRouter ({ loader, env = process.env, envFor = () => env } = {}) {
  const router = express.Router();
  router.use(express.json({ limit: '64kb' }));
  const body = req => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
  const pick = value => comparator.fromFlags({ tenant: value.tenant, legacy: value.legacy, multitenant: value.multitenant,
    host: value.host, window: value.window, collections: value.collections, pageSize: value.pageSize,
    out: value.out === undefined ? undefined : REQUEST_OUT_REFUSED }, envFor(value));
  const answer = (res, receipt) => res.status(receipt.checked.some(check => check.name === 'arguments') ? 400 : 200).json(receipt);
  router.post('/compare', async (req, res, next) => {
    try { answer(res, await comparator.compare(pick(body(req)))); } catch (error) { next(error); }
  });
  router.post('/repair', async (req, res, next) => {
    try {
      let run = loader;
      if (!run) try { run = require('./loader').create({ env }); } catch { run = undefined; }
      // Without a usable loader command, repair answers its argument receipt.
      answer(res, await comparator.repair({ ...pick(body(req)), loader: run }));
    } catch (error) { next(error); }
  });
  return router;
}

module.exports = { createRouter };
