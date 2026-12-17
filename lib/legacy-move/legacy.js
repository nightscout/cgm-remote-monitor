'use strict';

// The legacy adapter (roadmap section 4.6): the one narrow interface to the
// provider's legacy tenant-per-pod Deployment.
//   scale(tenant, replicas, { hostname })  0 at the flip (ConfigMap and database kept), 1 at a rollback
//   remove(tenant, { hostname })            at retire: Deployment, ConfigMap and database removed
// The reference implementation runs a configured command (no shell):
//   <command> scale --tenant <uuid> --hostname <host> --replicas <n>
//   <command> remove --tenant <uuid> --hostname <host>
// exit 0 is success. Provider adapters are private and out of scope.
const { spawn } = require('node:child_process');
const fail = (code, detail) => Object.assign(new Error(code), { code, detail });

function command (argv, { timeoutMs = 600000, env = process.env } = {}) {
  const run = args => new Promise((resolve, reject) => {
    if (!Array.isArray(argv) || !argv.length) return reject(fail('MIGRATION_LEGACY_UNCONFIGURED'));
    let child;
    try { child = spawn(argv[0], [...argv.slice(1), ...args], { stdio: ['ignore', 'ignore', 'ignore'], env, shell: false }); } catch { return reject(fail('MIGRATION_LEGACY_FAILED', 'could not start')); }
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(fail('MIGRATION_LEGACY_FAILED', 'timeout')); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); reject(fail('MIGRATION_LEGACY_FAILED', 'could not start')); });
    child.on('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(fail('MIGRATION_LEGACY_FAILED', 'exit ' + code)); });
  });
  return Object.freeze({
    scale: (tenant, replicas, { hostname }) => run(['scale', '--tenant', tenant, '--hostname', hostname, '--replicas', String(replicas)]),
    remove: (tenant, { hostname }) => run(['remove', '--tenant', tenant, '--hostname', hostname])
  });
}

module.exports = { command };
