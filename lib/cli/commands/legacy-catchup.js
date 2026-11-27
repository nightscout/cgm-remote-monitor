'use strict';

// `nightscout legacy-catchup`: the legacy move's one-shot multitenant -> legacy
// catch-up (lib/legacy-move/catchup.js), run by the controller inside a
// rollback. Prints one receipt line. The credential comes from a file, never
// an argument.
//   nightscout legacy-catchup --tenant <uuid> --multitenant <origin> --host <public host>
//                             --legacy <origin> --credential-file <path> [--max-frames N]
// Exit 0 caught up; 1 not; 64 usage.
const fs = require('node:fs');

async function run (args, io) {
  const flags = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!/^--[a-z-]+$/.test(args[i] || '') || args[i + 1] === undefined) { io.stderr.write('nightscout legacy-catchup: usage error\n'); return 64; }
    flags[args[i].slice(2)] = args[i + 1];
  }
  const missing = ['tenant', 'multitenant', 'host', 'legacy', 'credential-file'].filter(key => !flags[key]);
  if (missing.length) { io.stderr.write('nightscout legacy-catchup: missing --' + missing.join(', --') + '\n'); return 64; }
  let credential;
  try { credential = fs.readFileSync(flags['credential-file'], 'utf8').trim(); } catch { io.stderr.write('nightscout legacy-catchup: cannot read the credential file\n'); return 64; }
  const result = await require('../../legacy-move/catchup').run({ tenant: flags.tenant, multitenant: flags.multitenant, host: flags.host, legacy: flags.legacy,
    credential, ...(flags['max-frames'] ? { maxFrames: Number(flags['max-frames']) } : {}) });
  io.stdout.write(JSON.stringify(result) + '\n');
  return result.ok ? 0 : 1;
}

module.exports = { run };
