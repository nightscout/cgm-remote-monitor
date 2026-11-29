'use strict';

// Realtime builds the browser frame from its own window read (contracts C2(5),
// C2(6), C2(9)). Nothing here writes.
//
// Trigger and limit. The level read (`completions`) is one batched read of the
// evaluator's completed-work rows for the watched tenants asked about. Per
// tenant it reports the completion key (the completed clock, the settings
// identity and the restore generation the completion was made under) and
// whether that completion covers every input the row has observed. The
// runtime reads a tenant's window only when its key differs from the one its
// frame was read at and the completion covers: at most once per evaluator
// completion, per tenant, per replica. Writes the evaluator has not completed
// move nothing here; they wait for the completion that covers them.
//
// Ordering. The window read (`projection`) is one REPEATABLE READ snapshot.
// After the write clock and the lifecycle generation, and before any window
// row, it reads the same completed-work row and refuses unless the completion
// covers what the row has observed in that snapshot. Every supported writer
// marks the row in its own transaction (lib/writer-driven), so a window row
// the snapshot holds is covered by a completion the snapshot holds. The frame
// is built from those rows with the evaluator's own component and data loader
// (lib/data/tenant-projection-evaluator.js, lib/data/ddata.js). Hint fields are
// never applied as data: a wake names tenants only.
//
// Restore. The generation is read in the same snapshot; one that differs from
// the operation window's, or from the completion's, withholds the frame. The
// runtime resets a cell whose generation changed (lib/server/realtime/runtime.js).
const scope = require('../../storage/tenant-scope');
const work = require('../../pgstream/work-state');
const evaluator = require('../../data/tenant-projection-evaluator');

// The collections the frame carries (lib/data/views/bounds.js properties:
// food and activity read nothing). A realtime window handle is built over these
// only, so the window role needs no grant on the others.
const FRAME_DOMAINS = Object.freeze(['entries', 'treatments', 'devicestatus', 'profile']);
const fail = code => { throw Object.assign(new Error(code), { code }); };
const TABLE = /^"[a-z][a-z0-9_]{0,62}"\.tenant_consumer_checkpoint$/;
const COMPLETED = /^evaluator-[A-Za-z0-9_-]{1,100}-completed$/;

function binding ({ table, consumer }) {
  if (!TABLE.test(table || '') || !COMPLETED.test(consumer || '')) throw new TypeError('Explicit evaluator completed-work row required');
  return Object.freeze({ table, consumer });
}

// Every source the row has observed is completed at or above it, and some
// completion exists. Versions are bigint text (lib/pgstream/work-state.js).
function covered (row) {
  if (!row || row.work_version !== 2 || row.output_revision === null || row.output_revision === undefined || String(row.output_revision) === '0') return false;
  const state = work.state(row);
  return Object.entries(state.observed).every(([source, value]) => state.completed[source] !== undefined && BigInt(state.completed[source]) >= BigInt(value));
}
// What one completion is, for "at most once per completion": the completed
// clock vector, the settings identity and the restore generation.
function completionKey (row) {
  const state = work.state(row);
  return JSON.stringify([work.array(state.completed), row.output_identity ?? null,
    row.output_restore_generation === null || row.output_restore_generation === undefined ? null : String(row.output_restore_generation)]);
}
// The frame's order across publications (protocol.js order): the completed
// clock of the `clock` source, monotone per tenant within a generation.
function completedClock (row) { return work.state(row).completed.clock ?? '0'; }

const COLUMNS = 'tenant_id::text AS tenant,contract_digest,work_version,work_enabled,work_observed,work_completed,' +
  'output_identity,output_revision::text AS output_revision,output_restore_generation::text AS output_restore_generation';

// The level read: one statement for the addressed tenants, plus the trusted
// activity scan the existing level read makes. `eligible:false` is a
// completed read that refuses the tenant.
function completions ({ connection, completed, trusted, owner = () => {} }) {
  const { table, consumer } = binding(completed);
  if (typeof connection?.readOnly !== 'function' || typeof trusted?.scan !== 'function') throw new TypeError('Explicit realtime level read required');
  const policy = require('../../tenant-activity/policy');
  const counters = { polls: 0, failures: 0 };
  const read = async tenants => {
    counters.polls++;
    try {
      if (!Array.isArray(tenants) || new Set(tenants).size !== tenants.length) throw new TypeError('Distinct addressed realtime tenants required');
      if (!tenants.length) return new Map();
      for (const tenant of tenants) owner(tenant);
      const metadata = await trusted.scan(tenants);
      const rows = (await connection.readOnly('SELECT /* realtime-completions */ ' + COLUMNS + ' FROM ' + table +
        ' WHERE consumer=$1 AND tenant_id=ANY($2::uuid[])', [consumer, tenants])).rows;
      const found = new Map(rows.map(row => [row.tenant, row]));
      return new Map(tenants.map(tenant => {
        const row = found.get(tenant), control = metadata.get(tenant);
        const eligible = !!control && row?.work_enabled === true && row.work_version === 2 && policy.eligible('read', control.activity.state);
        return [tenant, eligible ? { eligible, completion: Object.freeze({ key: completionKey(row), covered: covered(row) }) } : { eligible }];
      }));
    } catch (error) { counters.failures++; throw error; }
  };
  read.stats = () => Object.freeze({ ...counters });
  return read;
}

// One tenant's frame from its own window. `replay` is a non-resident level
// window handle (lib/storage/postgres-durable-replay.js) on realtime's
// read-only window connection; `current` is realtime's settings entry
// (identity, env). The evaluator component is the one the evaluator runs;
// realtime keeps no input between reads (evict after each).
function projection ({ replay, current, completed, operationWindow, maxRows, maxBytes, language }) {
  const { table, consumer } = binding(completed);
  if (typeof replay?.window !== 'function' || replay.level !== true || replay.residentWindow === true) throw new TypeError('Realtime requires a non-resident level window');
  if (!current || typeof current.identity !== 'string' || !current.env) throw new TypeError('Realtime settings entry required');
  if (typeof language?.translate !== 'function') throw new TypeError('Realtime frame language required');
  let snapshot = null;
  // Read in the window's snapshot, after its clock and generation.
  const gate = async ({ query, head }) => {
    const row = (await query('SELECT /* realtime-window-completion */ ' + COLUMNS + ' FROM ' + table + ' WHERE tenant_id=$1 AND consumer=$2',
      [current.tenant, consumer])).rows[0];
    if (!row || row.work_version !== 2 || row.work_enabled !== true) fail('REALTIME_WINDOW_NOT_ELIGIBLE');
    // C2(6): the frame waits for the completion covering what the snapshot holds.
    if (!covered(row)) fail('REALTIME_WINDOW_COMPLETION_PENDING');
    // The completion was computed under these settings (typed-checkpoint.js output()).
    if (row.output_identity !== current.identity) fail('REALTIME_WINDOW_CONFIG_CHANGED');
    // C2(9): the restore generation, from the same snapshot.
    if (row.output_restore_generation !== head.generation) fail('REALTIME_WINDOW_RESTORE_GENERATION');
    if (operationWindow && String(operationWindow.currentGeneration(current.tenant)) !== head.generation) fail('REALTIME_WINDOW_RESTORE_GENERATION');
    snapshot = Object.freeze({ key: completionKey(row), clock: completedClock(row), outputRevision: row.output_revision, generation: head.generation });
    return snapshot;
  };
  const source = Object.freeze({ level: true,
    window: options => replay.window({ ...options, gate }),
    reconcile () { fail('REALTIME_WINDOW_ONLY'); },
    signature () { fail('REALTIME_WINDOW_ONLY'); } });
  const component = evaluator({ tenant: current.tenant, replay: source, connection: { query () { fail('REALTIME_WINDOW_ONLY'); } },
    env: current.env, language, maxRows, maxBytes, includeFrame: true });
  return Object.freeze({
    async acquire ({ at = Date.now() } = {}) {
      snapshot = null;
      try {
        const result = await scope.withTenant(current.tenant, () => component.evaluate({ at }));
        if (!snapshot) fail('REALTIME_WINDOW_COMPLETION_PENDING');
        return { tenant: current.tenant, checkpoint: snapshot.clock, completion: snapshot.key, generation: snapshot.generation,
          outputRevision: snapshot.outputRevision, frame: result.frame, read: 'window' };
      } finally { component.evict(); }
    },
    close () { component.close(); }
  });
}

module.exports = { FRAME_DOMAINS, completions, projection, covered, completionKey, completedClock };
