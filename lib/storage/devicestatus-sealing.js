'use strict';

// Multitenant device status, decision devicestatus-tenant-day-seal. Recent
// documents are JSONB rows in daily partitions of devicestatus_rows. Older
// days are one row per (tenant, day) in devicestatus_days: a zstd body made
// and read in Node (devicestatus-days.js), the day's tagged ids, identifiers
// and devices, the least and largest numeric srvModified and the member count. The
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

const { SCHEMA } = require('../migrations/postgres-check');
const HOT_MS = 72 * 3600000;

// The device-status relations (migrations/postgres/0003_devicestatus.sql).
const NAMES = Object.freeze({ ns: SCHEMA, keys: SCHEMA, rows: SCHEMA + '.devicestatus_rows', view: SCHEMA + '.devicestatus',
  days: SCHEMA + '.devicestatus_days', lock: SCHEMA + '.tenant_seal_lock', tenantKey: SCHEMA + '.storage_tenant_key()' });
const names = () => NAMES;

module.exports = { HOT_MS, names };
