'use strict';

const scope = require('../storage/tenant-scope');
const c = require('./contract');

function connection (value, method) {
  if (typeof value?.query !== 'function' || typeof value?.[method] !== 'function') throw new TypeError('Alarm state requires explicit tenant transaction capability');
}
function createWriter ({ connection: db, authorizeInTransaction, admitAckInTransaction } = {}) {
  connection(db, 'transaction');
  if (typeof authorizeInTransaction !== 'function') throw new TypeError('Alarm writer requires current transaction-bound authority');
  if (admitAckInTransaction !== undefined && typeof admitAckInTransaction !== 'function') throw new TypeError('Explicit optional ACK admission capability required');
  const table = c.TABLE;
  const COLUMNS = 'tenant_id,alarm_group,alarm_level,alarm_direction,acked_at,expires_at';
  // A snooze replaces an expired one. `extend` (an urgent ACK's warning row)
  // also replaces a running one that ends sooner, never a longer one (C2(8)).
  async function upsert (tenant, group, level, direction, at, expiry, extend = false) {
    const saved = await db.query('INSERT INTO ' + table + ' AS existing (' + COLUMNS + ')' +
      ' VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,alarm_group,alarm_level,alarm_direction) DO UPDATE' +
      ' SET acked_at=EXCLUDED.acked_at,expires_at=EXCLUDED.expires_at WHERE existing.expires_at <= EXCLUDED.acked_at' +
      (extend ? ' OR existing.expires_at < EXCLUDED.expires_at' : '') +
      ' RETURNING ' + COLUMNS, [tenant, group, level, direction, at, expiry]);
    if (saved.rows.length === 1) return { accepted: true, row: c.row(saved.rows[0], tenant) };
    if (saved.rows.length) c.fail('ALARM_PERSISTENCE_INVALID');
    const previous = await db.query('SELECT ' + COLUMNS + ' FROM ' + table +
      ' WHERE tenant_id=$1 AND alarm_group=$2 AND alarm_level=$3 AND alarm_direction=$4', [tenant, group, level, direction]);
    if (previous.rows.length !== 1) c.fail('ALARM_PERSISTENCE_INVALID');
    return { accepted: false, row: c.row(previous.rows[0], tenant) };
  }
  return Object.freeze({
    async ack (operation) {
      const tenant = c.tenant(operation?.tenant), input = c.args(operation?.args);
      return scope.withTenant(tenant, () => db.transaction(async () => {
        // Admission is repeated inside the write boundary using the original
        // socket credential. A transport identity is never client authority.
        if (await authorizeInTransaction({ connection: db, operation }) !== true) c.fail('ALARM_AUTHORITY_REFUSED');
        const time = await db.query('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now_ms');
        if (time.rows.length !== 1) c.fail('ALARM_TIME_INVALID');
        let at = c.storedInstant(time.rows[0].now_ms);
        // Without a selected producer the ACK keeps what the client sent.
        let direction = input.eventName || '', duration = input.duration ?? c.DEFAULT_DURATION;
        // Selected producer state is locked before any suppression row write.
        if (admitAckInTransaction) {
          const decision = await admitAckInTransaction({connection: db, operation, at});
          if (!decision || typeof decision.accepted !== 'boolean') c.fail('ALARM_ADMISSION_INVALID');
          at = c.storedInstant(decision.at);
          if (!decision.accepted) return Object.freeze({accepted:false,rows:Object.freeze([])});
          // The decision names the active alarm's direction and the duration.
          direction = c.direction(decision.direction);
          duration = decision.duration;
          if (!Number.isSafeInteger(duration) || duration < 1) c.fail('ALARM_ADMISSION_INVALID');
          // The selected state fence may have waited: original socket authority
          // must still be current before the suppression mutation.
          if (await authorizeInTransaction({connection:db,operation}) !== true) c.fail('ALARM_AUTHORITY_REFUSED');
        }
        const expiry = c.instant(at + duration);
        const primary = await upsert(tenant, input.group, input.level, direction, at, expiry);
        const rows = [primary.row];
        // An accepted urgent ACK covers the same direction's warning to its
        // own expiry, never shortening a longer warning snooze.
        if (primary.accepted && input.level === 2) rows.push((await upsert(tenant, input.group, 1, direction, at, expiry, true)).row);
        return Object.freeze({ accepted: primary.accepted, rows: Object.freeze(rows) });
      })); // Never return success before the connection confirms COMMIT.
    }
  });
}
function createReader ({ connection: db, maxRows, maxBytes } = {}) {
  connection(db, 'readOnlyTransaction');
  const table = c.TABLE;
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows >= Number.MAX_SAFE_INTEGER ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('Alarm reader requires explicit row/byte bounds');
  const reader = {
    async read ({ tenant: rawTenant, at }) {
      const tenant = c.tenant(rawTenant); c.instant(at);
      return scope.withTenant(tenant, () => db.readOnlyTransaction(async () => {
        // Equality remains suppressed: legacy emission requires cycle time > expiry.
        const found = await db.query('SELECT tenant_id,alarm_group,alarm_level,alarm_direction,acked_at,expires_at FROM ' + table +
          ' WHERE tenant_id=$1 AND expires_at >= $2 ORDER BY alarm_group COLLATE "C",alarm_level,alarm_direction COLLATE "C" LIMIT $3', [tenant, at, maxRows + 1]);
        if (found.rows.length > maxRows) c.fail('ALARM_READ_ROW_BOUND');
        const rows = found.rows.map(row => c.row(row, tenant));
        if (Buffer.byteLength(JSON.stringify(rows)) > maxBytes) c.fail('ALARM_READ_BYTE_BOUND');
        return Object.freeze(rows);
      }));
    },
    async allows ({ tenant, notification, at }) {
      const rows = await reader.read({ tenant, at });
      return require('./cycle').filterEmitted([notification], rows, { tenant, at }).length === 1;
    }
  };
  return Object.freeze(reader);
}
module.exports = { createWriter, createReader };
