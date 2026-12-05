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
const columns = ['object_id', 'created_at', 'device', '"date"', 'identifier', '"srvModified"', '"isValid"', 'resend_order', 'day'];
const CANONICAL = "'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'";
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

function build (options) {
  const { ns, rows, view, days, lock, tenantKey, keys } = names(options);
  const tenant = "NULLIF(current_setting('app.current_tenant_id',true),'')::uuid";
  const key = '(SELECT ' + tenantKey + ')';
  const returning = ' RETURNING ' + columns.join(',') + ' INTO ' + columns.map(name => 'NEW.' + name).join(',');
  const duplicate = (constraint) => `RAISE EXCEPTION USING ERRCODE='unique_violation', MESSAGE='duplicate device-status ${constraint === 'devicestatus_pkey' ? 'identity' : 'identifier'}',
        CONSTRAINT='${constraint}', TABLE='devicestatus_rows', SCHEMA=${"'" + options.namespace + "'"}`;
  return [
    require('node:fs').readFileSync(require.resolve('./clinical-instant.sql'), 'utf8').trim().replace('PARALLEL SAFE', 'PARALLEL UNSAFE'),
    'REVOKE ALL ON FUNCTION clinical_instant_ms(jsonb) FROM PUBLIC',
    // Pre-release schema in place (prerelease-schema-in-place): no data migration.
    `ALTER TABLE ${ns}.devicestatus ADD CONSTRAINT tenant_days_require_empty CHECK (false) NOT VALID`,
    `ALTER TABLE ${ns}.devicestatus VALIDATE CONSTRAINT tenant_days_require_empty`,
    `DROP TABLE ${ns}.devicestatus`,
    // The UTC day of a canonical created_at text, else NULL: every stored row
    // has one (devicestatus-created-at-canonical). Its text prefix is the day,
    // so a created_at range bounds the sealed days to read (devicestatus-days.js restriction).
    `CREATE FUNCTION ${ns}.devicestatus_day_of(v jsonb) RETURNS date LANGUAGE sql IMMUTABLE PARALLEL UNSAFE
      SET search_path = pg_catalog RETURN CASE WHEN jsonb_typeof(v)='string'
        AND (v #>> '{}') COLLATE "C" ~ ${CANONICAL}
        AND ${ns}.clinical_instant_ms(v) IS NOT NULL THEN substr(v #>> '{}',1,10)::date END`,
    `REVOKE ALL ON FUNCTION ${ns}.devicestatus_day_of(jsonb) FROM PUBLIC`,
    `CREATE TABLE ${rows} (
      tenant integer NOT NULL DEFAULT ${tenantKey} REFERENCES ${keys}.storage_tenant_keys(tenant_key),
      doc jsonb NOT NULL CHECK (jsonb_typeof(doc) = 'object'),
      object_id bytea NOT NULL GENERATED ALWAYS AS (CASE WHEN jsonb_typeof(doc -> '_id') = 'string'
        AND (doc ->> '_id') COLLATE "C" ~ '^[0-9a-f]{24}$' THEN decode(doc ->> '_id', 'hex') END) STORED,
      created_at text COLLATE "C" NOT NULL GENERATED ALWAYS AS (CASE WHEN jsonb_typeof(doc -> 'created_at') = 'string' THEN doc ->> 'created_at' END) STORED,
      device text GENERATED ALWAYS AS (CASE WHEN jsonb_typeof(doc -> 'device') = 'string' THEN doc ->> 'device' END) STORED,
      "date" double precision GENERATED ALWAYS AS (CASE WHEN jsonb_typeof(doc -> 'date') = 'number'
        AND abs((doc ->> 'date')::numeric) <= 8640000000000000 THEN (doc ->> 'date')::double precision END) STORED,
      identifier text GENERATED ALWAYS AS (CASE WHEN jsonb_typeof(doc -> 'identifier') = 'string' THEN doc ->> 'identifier' END) STORED,
      "srvModified" bigint GENERATED ALWAYS AS (CASE WHEN jsonb_typeof(doc -> 'srvModified') = 'number'
        AND (doc ->> 'srvModified') ~ '^-?[0-9]{1,16}$' THEN (doc ->> 'srvModified')::bigint END) STORED,
      "isValid" boolean GENERATED ALWAYS AS (CASE WHEN jsonb_typeof(doc -> 'isValid') = 'boolean' THEN (doc ->> 'isValid')::boolean END) STORED,
      resend_order bigint NOT NULL GENERATED BY DEFAULT AS IDENTITY,
      day date NOT NULL,
      CONSTRAINT devicestatus_created_at_canonical CHECK (created_at ~ ${CANONICAL}),
      CONSTRAINT devicestatus_pkey PRIMARY KEY (tenant, object_id, day)) PARTITION BY RANGE (day)`,
    // Thawed days and late arrivals for a day without its own partition land
    // here until the seal job folds them.
    `CREATE TABLE ${ns}.devicestatus_rows_default PARTITION OF ${rows} DEFAULT`,
    // A3: a device-status document (Trio's about 2 kB compressed) stays in the
    // heap row, so the window and the seal read one page per row, not its TOAST
    // chunks. Set on the parent, it holds for the default partition and every
    // partition created afterwards. Every other varlena column is MAIN too: the
    // toaster moves EXTENDED columns out of line before it compresses a MAIN
    // one, so with doc alone MAIN a row over the 2 kB target sent its 24-byte
    // created_at to TOAST, and each sort or compare on it read TOAST pages
    // (v1 count=288: 116 -> 6,165 pages, measured at the round-5 freeze).
    `ALTER TABLE ${rows} ALTER COLUMN doc SET STORAGE MAIN, ALTER COLUMN object_id SET STORAGE MAIN, ALTER COLUMN created_at SET STORAGE MAIN, ALTER COLUMN device SET STORAGE MAIN, ALTER COLUMN identifier SET STORAGE MAIN`,
    `CREATE INDEX devicestatus_tenant_created_identifier_date ON ${rows} (tenant, created_at DESC, identifier DESC, "date" DESC)`,
    `CREATE INDEX devicestatus_tenant_modified ON ${rows} (tenant, "srvModified" ASC)`,
    `CREATE UNIQUE INDEX devicestatus_identifier_unique ON ${rows} (tenant, identifier, day) WHERE identifier IS NOT NULL AND identifier <> ''`,
    `ALTER TABLE ${rows} ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${rows} FORCE ROW LEVEL SECURITY`,
    `CREATE POLICY devicestatus_tenant_isolation ON ${rows} USING (tenant = ${key}) WITH CHECK (tenant = ${key})`,
    `CREATE TABLE ${days} (
      tenant integer NOT NULL REFERENCES ${keys}.storage_tenant_keys(tenant_key),
      day date NOT NULL,
      body bytea NOT NULL,
      ids bytea[] NOT NULL,
      identifiers text[] COLLATE "C",
      max_srv_modified bigint,
      min_srv_modified bigint,
      count integer NOT NULL CHECK (count > 0 AND count = cardinality(ids)),
      PRIMARY KEY (tenant, day))`,
    // The body is already compressed.
    `ALTER TABLE ${days} ALTER COLUMN body SET STORAGE EXTERNAL`,
    // v3 /history (C1(5), devicestatus-days.js changedSince): changed days in
    // order of their least stamp, and the days a cursor falls inside.
    `CREATE INDEX devicestatus_days_history ON ${days} (tenant, max_srv_modified) INCLUDE (min_srv_modified, day)`,
    `CREATE INDEX devicestatus_days_history_from ON ${days} (tenant, min_srv_modified) INCLUDE (max_srv_modified, day)`,
    // No index on the sealed identifiers (C1(6), C3(5)): no serving plan used the GIN.
    `ALTER TABLE ${days} ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${days} FORCE ROW LEVEL SECURITY`,
    `CREATE POLICY devicestatus_days_tenant ON ${days} USING (tenant = ${key}) WITH CHECK (tenant = ${key})`,
    // Seal/edit ordering (storage-volume brief 5.1): the sealer takes FOR
    // UPDATE, a device-status write takes FOR KEY SHARE in its own statement
    // after the write clock, so its next statement sees a published day.
    `CREATE TABLE ${lock} (tenant_id uuid PRIMARY KEY)`,
    `ALTER TABLE ${lock} ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${lock} FORCE ROW LEVEL SECURITY`,
    `CREATE POLICY tenant_seal_lock_tenant ON ${lock} USING (tenant_id=${tenant}) WITH CHECK (tenant_id=${tenant})`,
    // tenant_id is the bound tenant (row security shows no other row) and
    // id_kind a constant: the in-process {id_kind, doc} row shape and the
    // write clock's overlap read keep working. The view stays auto-updatable
    // for DELETE; INSERT and UPDATE go through the trigger.
    `CREATE VIEW ${view} WITH (security_invoker=true) AS SELECT ${tenant} AS tenant_id, doc, 'objectid'::text AS id_kind,
      doc ->> '_id' AS "_id", ${columns.join(', ')} FROM ${rows}`,
    `CREATE FUNCTION ${ns}.devicestatus_write() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $write$
DECLARE
  claimed text := NEW.doc ->> 'identifier';
  oid bytea;
  d date;
BEGIN
  IF jsonb_typeof(NEW.doc -> '_id') IS DISTINCT FROM 'string' OR (NEW.doc ->> '_id') COLLATE "C" !~ '^[0-9a-f]{24}$' THEN
    RAISE EXCEPTION 'IDENTITY_UNSUPPORTED';
  END IF;
  IF jsonb_typeof(NEW.doc -> 'identifier') IS DISTINCT FROM 'string' OR claimed = '' THEN claimed := NULL; END IF;
  oid := decode(NEW.doc ->> '_id', 'hex');
  d := ${ns}.devicestatus_day_of(NEW.doc -> 'created_at');
  IF TG_OP='INSERT' THEN
    -- The rows' tenant column defaults to the bound tenant's key: allocate it on a first write.
    PERFORM ${keys}.ensure_storage_tenant_key();
    -- devicestatus-identity-day-bound: every hot row, and the sealed day of
    -- the record's own created_at only.
    IF EXISTS (SELECT FROM ${rows} WHERE tenant=${key} AND object_id=oid)
      OR EXISTS (SELECT FROM ${days} WHERE tenant=${key} AND day=d AND ids @> ARRAY[oid]) THEN
      ${duplicate('devicestatus_pkey')};
    END IF;
  ELSE
    IF oid IS DISTINCT FROM OLD.object_id THEN
      RAISE EXCEPTION 'DEVICE_STATUS_IDENTITY_IMMUTABLE';
    END IF;
    IF claimed IS NOT DISTINCT FROM OLD.identifier THEN claimed := NULL; END IF;
  END IF;
  IF claimed IS NOT NULL AND (EXISTS (SELECT FROM ${rows} WHERE tenant=${key} AND identifier=claimed
      AND (TG_OP='INSERT' OR object_id IS DISTINCT FROM OLD.object_id))
    OR EXISTS (SELECT FROM ${days} WHERE tenant=${key} AND day=d AND identifiers @> ARRAY[claimed COLLATE "C"])) THEN
    ${duplicate('devicestatus_identifier_unique')};
  END IF;
  IF TG_OP='INSERT' THEN
    INSERT INTO ${rows}(doc,day) VALUES(NEW.doc,d)${returning};
  ELSE
    UPDATE ${rows} SET doc=NEW.doc, day=d WHERE tenant=${key} AND object_id=OLD.object_id${returning};
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  RETURN NEW;
END
$write$`,
    `REVOKE ALL ON FUNCTION ${ns}.devicestatus_write() FROM PUBLIC`,
    `CREATE TRIGGER devicestatus_write INSTEAD OF INSERT OR UPDATE ON ${view} FOR EACH ROW EXECUTE FUNCTION ${ns}.devicestatus_write()`
  ];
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

module.exports = { NAME, KIND, HOT_MS, build, grants, selected, names };
