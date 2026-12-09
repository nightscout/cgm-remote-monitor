'use strict';

// Realtime builds the browser frame from its own window read (contracts C2(5),
// C2(6) as amended 2026-11-29, C2(9)). Nothing here writes.
//
// Trigger and limit. The level read (`changes`) is the trusted metadata scan
// realtime already makes for the watched tenants asked about: activity and the
// tenant write clock, in one statement. Per tenant it reports the clock key
// (last_stamp, last_delete_stamp) and the settings key (settings version,
// policy generation: realtime's settings identity, C2(5)). The runtime reads a
// tenant's window when either differs from the one its frame was read at, so a
// settings-only change rebuilds the frame without a clinical write; at most one read is in
// flight per tenant, and changes that arrive during a read coalesce into one
// follow-up (lib/server/realtime/runtime.js).
//
// Ordering. Frames and alarms are independent (C2(6)): a frame is sent once
// the committed write is read, without waiting for the evaluator; alarms keep
// the evaluator's notification handoff. The window read (`projection`) is one
// REPEATABLE READ snapshot of the write clock, the lifecycle generation and the
// window (lib/storage/postgres-durable-replay.js level window), decoded in
// Node. The frame is built with the evaluator's own component and data
// loader (lib/data/tenant-projection-evaluator.js, lib/data/ddata.js). Hint
// fields are never applied as data: a wake names tenants only.
//
// Resident window (C2(5) as amended 2026-11-30, A4). With a stamped replay the
// component keeps the tenant's window between reads and each read brings it up
// to date from the rows stamped after the clock floor it was read at
// (resident-window.js readStamped); a first load, a restore generation, a
// delete stamp (C4(6)), a row above the snapshot's floor and the periodic
// self-check read in full, each counted by reason. A settings identity change
// creates a new projection (runtime.js), so its first read is a full read.
//
// Restore. The generation is read in the same snapshot; one that differs from
// the operation window's withholds the frame, and the runtime resets a cell
// whose generation changed.
const scope = require('../../storage/tenant-scope');
const evaluator = require('../../data/tenant-projection-evaluator');

// The collections the frame carries (lib/data/views/bounds.js properties:
// food and activity read nothing). A realtime window handle is built over these
// only, so the window role needs no grant on the others.
const FRAME_DOMAINS = Object.freeze(['entries', 'treatments', 'devicestatus', 'profile']);
const fail = code => { throw Object.assign(new Error(code), { code }); };
// One key per committed change the write clock records (decision
// write-clock-complete: every supported write, hard deletes included, moves it).
const clockKey = signature => JSON.stringify([String(signature.stamp), String(signature.deleted)]);
// The settings a frame is built under: the scan's (settings, policy) and the
// settings entry's (settingsVersion, policyGeneration) are the same columns
// (trusted-worker/postgres.js scan and read). Undefined when neither is known.
const settingsKey = (version, generation) => version == null && generation == null ? undefined
  : JSON.stringify([String(version ?? ''), String(generation ?? '')]);

// The level read. `eligible:false` is a completed read that refuses the tenant
// (absent, not readable, or not provisioned with a write clock).
function changes ({ trusted, owner = () => {} }) {
  if (typeof trusted?.scan !== 'function') throw new TypeError('Explicit realtime level read required');
  const policy = require('../../tenant-activity/policy');
  const counters = { polls: 0, failures: 0 };
  const read = async tenants => {
    counters.polls++;
    try {
      if (!Array.isArray(tenants) || new Set(tenants).size !== tenants.length) throw new TypeError('Distinct addressed realtime tenants required');
      if (!tenants.length) return new Map();
      for (const tenant of tenants) owner(tenant);
      const metadata = await trusted.scan(tenants);
      return new Map(tenants.map(tenant => {
        const control = metadata.get(tenant);
        const eligible = !!control?.signature && policy.eligible('read', control.activity.state);
        const settings = eligible ? settingsKey(control.settings, control.policy) : undefined;
        return [tenant, eligible ? { eligible, clock: clockKey(control.signature), ...(settings === undefined ? {} : { settings }) } : { eligible }];
      }));
    } catch (error) { counters.failures++; throw error; }
  };
  read.stats = () => Object.freeze({ ...counters });
  return read;
}

// One tenant's frame from its own window. `replay` is a level window handle on
// realtime's connection (the window role), non-resident or stamped; `current`
// is realtime's settings entry (identity, env). With a stamped replay the
// component (and with it the resident window) is kept until close().
function projection ({ replay, current, operationWindow, maxRows, maxBytes, language }) {
  if (typeof replay?.window !== 'function' || replay.level !== true || (replay.residentWindow === true && replay.stamped !== true)) {
    throw new TypeError('Realtime requires a non-resident or stamped level window');
  }
  const resident = replay.stamped === true;
  if (!current || typeof current.identity !== 'string' || !current.env) throw new TypeError('Realtime settings entry required');
  if (typeof language?.translate !== 'function') throw new TypeError('Realtime frame language required');
  let snapshot = null;
  const source = Object.freeze({ level: true, residentWindow: resident,
    async window (options) {
      const read = await replay.window(options);
      // C2(9): the restore generation, from the window's own snapshot.
      if (operationWindow && String(operationWindow.currentGeneration(current.tenant)) !== String(read.generation)) fail('REALTIME_WINDOW_RESTORE_GENERATION');
      snapshot = Object.freeze({ clock: clockKey(read.signature), stamp: String(read.signature.stamp), generation: String(read.generation) });
      return read;
    },
    reconcile () { fail('REALTIME_WINDOW_ONLY'); },
    signature () { fail('REALTIME_WINDOW_ONLY'); } });
  const component = evaluator({ tenant: current.tenant, replay: source, connection: { query () { fail('REALTIME_WINDOW_ONLY'); } },
    env: current.env, language, maxRows, maxBytes, includeFrame: true });
  return Object.freeze({
    async acquire ({ at = Date.now() } = {}) {
      snapshot = null;
      try {
        const result = await scope.withTenant(current.tenant, () => component.evaluate({ at }));
        if (!snapshot) fail('REALTIME_WINDOW_NOT_READ');
        // checkpoint: the write stamp the frame was read at (protocol.js order).
        return { tenant: current.tenant, checkpoint: snapshot.stamp, clock: snapshot.clock, settings: settingsKey(current.settingsVersion, current.policyGeneration),
          generation: snapshot.generation, frame: result.frame, read: 'window' };
      } finally { if (!resident) component.evict(); }
    },
    close () { component.close(); }
  });
}

module.exports = { FRAME_DOMAINS, changes, projection, clockKey, settingsKey };
