'use strict';

// Multitenant device status, decision devicestatus-tenant-day-seal. Recent
// documents are JSONB rows in daily partitions of devicestatus_rows. Older
// days are one row per (tenant, day) in devicestatus_days: a zstd body made
// and read in Node (devicestatus-days.js), the day's tagged ids, identifiers
// and devices (0104_devicestatus_days_devices, a forward migration: NULL on a
// day sealed before it), the least and largest numeric srvModified and the member count. The
// seal job writes and verifies a tenant-day row, deletes the tenant's hot
// rows of that day in the same transaction, and drops a day's partition only
// once it is empty. Nothing is updated in place: an edit, delete or late
// arrival for a sealed day rewrites (DELETE + INSERT) that tenant-day row.
//
// The partition key includes the day. The view's trigger checks identity
// across the tenant's hot partitions and the sealed day of the record's own
// created_at only (devicestatus-identity-day-bound). Writers serialize on the
// write clock (write-clock-kept-until-measured), which makes the check
// race-free; the sealer moves identities only while it holds the tenant's
// seal lock. Every row has an ObjectId _id (record-identity-parity) and a
// canonical created_at (devicestatus-created-at-canonical).

const NAME = '0103_devicestatus_tenant_days';
const KIND = 'devicestatus-tenant-days-v1';
const HOT_MS = 72 * 3600000;
const IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/;

function quote (value, label) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value) || value.startsWith('pg_') ||
      ['public', 'information_schema'].includes(value)) throw new TypeError('Explicit ' + label + ' namespace required');
  return '"' + value + '"';
}

function names ({ namespace, storageKeysNamespace }) {
  const ns = quote(namespace, 'device-status'), keys = quote(storageKeysNamespace, 'storage-key');
  if (namespace === storageKeysNamespace) throw new TypeError('Distinct storage-key namespace required');
  return { ns, keys, rows: ns + '.devicestatus_rows', view: ns + '.devicestatus', days: ns + '.devicestatus_days',
    lock: ns + '.tenant_seal_lock', tenantKey: keys + '.storage_tenant_key()' };
}

const selected = catalogue => catalogue?.migrations?.some(m => m.operation?.kind === KIND) === true;

// mode: reader (evaluator, realtime), serving (api and the seal job's
// tenant-bound operator), restore, load (the cohort history load: reads and
// inserts only). Thaw and fold move members between the two tables with their
// original resend_order, so writers hold column INSERT on the physical rows'
// resend_order and day.
function grants ({ namespace, role, mode, storageKeysNamespace }) {
  if (!['serving', 'reader', 'restore', 'load'].includes(mode)) throw new TypeError('Invalid sealing grant mode');
  const { ns, rows, days, lock } = names({ namespace, storageKeysNamespace });
  const who = quote(role, 'role');
  const keys = require('./lean-storage-keys').grants({ namespace: storageKeysNamespace, role, mode: mode === 'reader' ? 'reader' : 'writer' });
  const fn = name => ns + '.' + name;
  const read = [`GRANT SELECT ON ${rows},${days} TO ${who}`, ...keys,
    `GRANT EXECUTE ON FUNCTION ${fn('clinical_instant_ms(jsonb)')},${fn('devicestatus_day_of(jsonb)')} TO ${who}`];
  if (mode === 'reader') return read;
  // load: the cohort history load (lib/tenant-archive/import.js, initial mode). It takes the seal lock
  // (INSERT ... ON CONFLICT DO NOTHING, then SELECT ... FOR UPDATE, which needs a column UPDATE), inserts hot rows
  // (doc, day; tenant and resend_order from their defaults) and closed days already sealed (resend order by
  // nextval), and reads both tables back. It never updates or deletes, and never writes through the view.
  if (mode === 'load') return [...read,
    `GRANT SELECT, INSERT(tenant_id), UPDATE(tenant_id) ON ${lock} TO ${who}`,
    `GRANT INSERT(doc,day) ON ${rows} TO ${who}`,
    `GRANT INSERT(tenant,day,body,ids,identifiers,devices,max_srv_modified,min_srv_modified,count) ON ${days} TO ${who}`,
    `GRANT USAGE ON SEQUENCE ${ns}.devicestatus_rows_resend_order_seq TO ${who}`
  ];
  return [...read,
    `GRANT SELECT, INSERT(tenant_id), UPDATE(tenant_id)${mode === 'restore' ? ', DELETE' : ''} ON ${lock} TO ${who}`,
    `GRANT INSERT(doc,day,resend_order), UPDATE(doc,day), DELETE ON ${rows} TO ${who}`,
    `GRANT INSERT(tenant,day,body,ids,identifiers,devices,max_srv_modified,min_srv_modified,count), DELETE ON ${days} TO ${who}`,
    `GRANT EXECUTE ON FUNCTION ${fn('devicestatus_write()')} TO ${who}`,
    // A tenant import writes closed days already sealed (lib/tenant-archive/import.js):
    // their members take resend order from this sequence. USAGE allows nextval only;
    // UPDATE (setval) stays refused by clinical readiness.
    ...(mode === 'restore' ? [`GRANT USAGE ON SEQUENCE ${ns}.devicestatus_rows_resend_order_seq TO ${who}`] : [])
  ];
}

module.exports = { NAME, KIND, HOT_MS, grants, selected, names };
