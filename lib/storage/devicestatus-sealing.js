'use strict';

// Multitenant device status, decision devicestatus-tenant-day-seal. Recent
// documents are JSONB rows in daily partitions of devicestatus_rows. Older
// days are one row per (tenant, day) in devicestatus_days: a zstd body made
// and read in Node (devicestatus-days.js), the day's tagged ids and
// identifiers, the largest numeric srvModified and the member count. The
// seal job writes and verifies a tenant-day row, deletes the tenant's hot
// rows of that day in the same transaction, and drops a day's partition only
// once it is empty. Nothing is updated in place: an edit, delete or late
// arrival for a sealed day rewrites (DELETE + INSERT) that tenant-day row.
//
// The partition key includes the day. The view checks the typed identity
// across the tenant's hot partitions and sealed member arrays. Clinical
// time can differ from both a resend's date and an ObjectId's creation
// time. Identifiers also span every day. Writers serialize on the write clock
// (write-clock-kept-until-measured), which makes the check race-free; the
// sealer moves identities only while it holds the tenant's seal lock.
const NAME = '0103_devicestatus_tenant_days';
const KIND = 'devicestatus-tenant-days-v1';
const HOT_MS = 72 * 3600000;
const columns = ['"_id"', 'created_at', 'device', '"date"', 'identifier', '"srvModified"', '"isValid"', 'event_ms', 'resend_order', 'day'];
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

// The tagged id of the lean layout: 0x01 + 12 bytes for an ObjectId,
// 0x00 + UTF-8 for a string (lean-clinical-codec).
const tagged = (kind, id) => `CASE ${kind} WHEN 'objectid' THEN '\\x01'::bytea || decode(${id},'hex') ELSE '\\x00'::bytea || convert_to(${id},'UTF8') END`;

function build (options) {
  const { ns, rows, view, days, lock, tenantKey, keys } = names(options);
  const tenant = "NULLIF(current_setting('app.current_tenant_id',true),'')::uuid";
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
    // The UTC day of a canonical created_at text; 'infinity' (never sealed)
    // for any other value. Its text prefix is the day, so a created_at range
    // bounds the sealed days to read (devicestatus-days.js restriction).
    `CREATE FUNCTION ${ns}.devicestatus_day_of(v jsonb) RETURNS date LANGUAGE sql IMMUTABLE PARALLEL UNSAFE
      SET search_path = pg_catalog RETURN CASE WHEN jsonb_typeof(v)='string'
        AND (v #>> '{}') COLLATE "C" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,3})?Z$'
        AND ${ns}.clinical_instant_ms(v) IS NOT NULL THEN substr(v #>> '{}',1,10)::date ELSE 'infinity'::date END`,
    `REVOKE ALL ON FUNCTION ${ns}.devicestatus_day_of(jsonb) FROM PUBLIC`,
    `CREATE TABLE ${rows} (
      tenant_id uuid NOT NULL,
      doc jsonb NOT NULL CHECK (jsonb_typeof(doc) = 'object'),
      id_kind text NOT NULL CHECK (id_kind IN ('objectid', 'string')),
      "_id" text NOT NULL GENERATED ALWAYS AS (CASE WHEN jsonb_typeof(doc -> '_id') = 'string' THEN doc ->> '_id' END) STORED,
      created_at text COLLATE "C" GENERATED ALWAYS AS (CASE WHEN jsonb_typeof(doc -> 'created_at') = 'string' THEN doc ->> 'created_at' END) STORED,
      device text GENERATED ALWAYS AS (CASE WHEN jsonb_typeof(doc -> 'device') = 'string' THEN doc ->> 'device' END) STORED,
      "date" numeric GENERATED ALWAYS AS (CASE WHEN jsonb_typeof(doc -> 'date') = 'number' THEN (doc ->> 'date')::numeric END) STORED,
      identifier text GENERATED ALWAYS AS (CASE WHEN jsonb_typeof(doc -> 'identifier') = 'string' THEN doc ->> 'identifier' END) STORED,
      "srvModified" numeric GENERATED ALWAYS AS (CASE WHEN jsonb_typeof(doc -> 'srvModified') = 'number' THEN (doc ->> 'srvModified')::numeric END) STORED,
      "isValid" boolean GENERATED ALWAYS AS (CASE WHEN jsonb_typeof(doc -> 'isValid') = 'boolean' THEN (doc ->> 'isValid')::boolean END) STORED,
      resend_order bigint NOT NULL GENERATED BY DEFAULT AS IDENTITY,
      event_ms bigint GENERATED ALWAYS AS (${ns}.clinical_instant_ms(doc -> 'created_at')) STORED,
      day date NOT NULL,
      CHECK ("_id" <> ''), CHECK (id_kind <> 'objectid' OR "_id" ~ '^[0-9a-f]{24}$'),
      CONSTRAINT devicestatus_pkey PRIMARY KEY (tenant_id, id_kind, "_id", day)) PARTITION BY RANGE (day)`,
    `CREATE TABLE ${ns}.devicestatus_rows_default PARTITION OF ${rows} DEFAULT`,
    `CREATE INDEX devicestatus_tenant_created_identifier_date ON ${rows} (tenant_id, created_at DESC, identifier DESC, "date" DESC)`,
    `CREATE INDEX devicestatus_tenant_created_device ON ${rows} (tenant_id, created_at, device)`,
    `CREATE INDEX devicestatus_tenant_modified ON ${rows} (tenant_id, "srvModified" ASC)`,
    `CREATE UNIQUE INDEX devicestatus_identifier_unique ON ${rows} (tenant_id, identifier, day) WHERE identifier IS NOT NULL AND identifier <> ''`,
    `CREATE INDEX devicestatus_tenant_event ON ${rows} (tenant_id, event_ms) WHERE event_ms IS NOT NULL`,
    `CREATE INDEX devicestatus_tenant_follower_exception ON ${rows} (tenant_id, created_at) WHERE event_ms IS NULL OR doc ? 'mills' OR created_at NOT LIKE '%Z'`,
    `ALTER TABLE ${rows} ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${rows} FORCE ROW LEVEL SECURITY`,
    `CREATE POLICY devicestatus_tenant_isolation ON ${rows} USING (tenant_id=${tenant}) WITH CHECK (tenant_id=${tenant})`,
    // Keep one bounded key range per sealed day. A tag plus all twelve
    // ObjectId bytes fits in thirteen bytes. Longer strings can share a
    // prefix; the writer always checks the full tagged id in candidate days.
    `CREATE FUNCTION ${ns}.devicestatus_id_bound(members bytea[], upper_bound boolean)
      RETURNS bytea LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog
      AS $$ SELECT substr(CASE WHEN upper_bound
        THEN (SELECT v FROM unnest(members) v WHERE v IS NOT NULL ORDER BY v DESC LIMIT 1)
        ELSE (SELECT v FROM unnest(members) v WHERE v IS NOT NULL ORDER BY v LIMIT 1) END,1,13) $$`,
    `REVOKE ALL ON FUNCTION ${ns}.devicestatus_id_bound(bytea[],boolean) FROM PUBLIC`,
    `CREATE TABLE ${days} (
      tenant integer NOT NULL REFERENCES ${keys}.storage_tenant_keys(tenant_key),
      day date NOT NULL CHECK (day <> 'infinity'::date),
      body bytea NOT NULL,
      ids bytea[] NOT NULL,
      min_id_prefix bytea GENERATED ALWAYS AS (${ns}.devicestatus_id_bound(ids,false)) STORED,
      max_id_prefix bytea GENERATED ALWAYS AS (${ns}.devicestatus_id_bound(ids,true)) STORED,
      identifiers text[] COLLATE "C",
      max_srv_modified bigint,
      count integer NOT NULL CHECK (count > 0 AND count = cardinality(ids)),
      PRIMARY KEY (tenant, day))`,
    // The body is already compressed.
    `ALTER TABLE ${days} ALTER COLUMN body SET STORAGE EXTERNAL`,
    `CREATE INDEX devicestatus_days_id_bounds ON ${days} (tenant, max_id_prefix, min_id_prefix)`,
    `CREATE INDEX devicestatus_days_history ON ${days} (tenant, max_srv_modified)`,
    `CREATE INDEX devicestatus_days_identifiers ON ${days} USING gin (identifiers)`,
    `ALTER TABLE ${days} ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${days} FORCE ROW LEVEL SECURITY`,
    `CREATE POLICY devicestatus_days_tenant ON ${days} USING (tenant = (SELECT ${tenantKey})) WITH CHECK (tenant = (SELECT ${tenantKey}))`,
    // Seal/edit ordering (storage-volume brief 5.1): the sealer takes FOR
    // UPDATE, a device-status write takes FOR KEY SHARE in its own statement
    // after the write clock, so its next statement sees a published day.
    `CREATE TABLE ${lock} (tenant_id uuid PRIMARY KEY)`,
    `ALTER TABLE ${lock} ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${lock} FORCE ROW LEVEL SECURITY`,
    `CREATE POLICY tenant_seal_lock_tenant ON ${lock} USING (tenant_id=${tenant}) WITH CHECK (tenant_id=${tenant})`,
    `CREATE VIEW ${view} WITH (security_invoker=true) AS SELECT tenant_id, doc, id_kind, ${columns.join(', ')} FROM ${rows}`,
    `CREATE FUNCTION ${ns}.devicestatus_write() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $write$
DECLARE
  claimed text := NEW.doc ->> 'identifier';
  stored_id bytea;
  id_prefix bytea;
BEGIN
  IF jsonb_typeof(NEW.doc -> '_id') IS DISTINCT FROM 'string' THEN RAISE EXCEPTION 'DEVICE_STATUS_IDENTITY_REQUIRED'; END IF;
  IF jsonb_typeof(NEW.doc -> 'identifier') IS DISTINCT FROM 'string' OR claimed = '' THEN claimed := NULL; END IF;
  IF TG_OP='INSERT' THEN
    stored_id := ${tagged('NEW.id_kind', "NEW.doc->>'_id'")};
    id_prefix := substr(stored_id,1,13);
    IF EXISTS (SELECT FROM ${rows} WHERE tenant_id=NEW.tenant_id AND id_kind=NEW.id_kind AND "_id"=NEW.doc->>'_id')
      OR EXISTS (SELECT FROM ${days} WHERE tenant=(SELECT ${tenantKey})
        AND max_id_prefix>=id_prefix AND min_id_prefix<=id_prefix AND ids @> ARRAY[stored_id]) THEN
      ${duplicate('devicestatus_pkey')};
    END IF;
  ELSE
    IF (NEW.tenant_id,NEW.id_kind,NEW.doc->>'_id') IS DISTINCT FROM (OLD.tenant_id,OLD.id_kind,OLD."_id") THEN
      RAISE EXCEPTION 'DEVICE_STATUS_IDENTITY_IMMUTABLE';
    END IF;
    IF claimed IS NOT DISTINCT FROM OLD.identifier THEN claimed := NULL; END IF;
  END IF;
  IF claimed IS NOT NULL AND (EXISTS (SELECT FROM ${rows} WHERE tenant_id=NEW.tenant_id AND identifier=claimed
      AND (TG_OP='INSERT' OR (id_kind,"_id") IS DISTINCT FROM (OLD.id_kind,OLD."_id")))
    OR EXISTS (SELECT FROM ${days} WHERE tenant=(SELECT ${tenantKey}) AND identifiers @> ARRAY[claimed COLLATE "C"])) THEN
    ${duplicate('devicestatus_identifier_unique')};
  END IF;
  IF TG_OP='INSERT' THEN
    INSERT INTO ${rows}(tenant_id,id_kind,doc,day) VALUES(NEW.tenant_id,NEW.id_kind,NEW.doc,${ns}.devicestatus_day_of(NEW.doc->'created_at'))${returning};
  ELSE
    UPDATE ${rows} SET id_kind=NEW.id_kind, doc=NEW.doc, day=${ns}.devicestatus_day_of(NEW.doc->'created_at')
      WHERE tenant_id=OLD.tenant_id AND id_kind=OLD.id_kind AND "_id"=OLD."_id"${returning};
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
// tenant-bound operator), restore. Thaw and fold move members between the
// two tables with their original resend_order, so writers hold column
// INSERT on the physical rows' resend_order and day.
function grants ({ namespace, role, mode, storageKeysNamespace }) {
  if (!['serving', 'reader', 'restore'].includes(mode)) throw new TypeError('Invalid sealing grant mode');
  const { ns, rows, days, lock } = names({ namespace, storageKeysNamespace });
  const who = quote(role, 'role');
  const keys = require('./lean-storage-keys').grants({ namespace: storageKeysNamespace, role, mode: mode === 'reader' ? 'reader' : 'writer' });
  const fn = name => ns + '.' + name;
  const read = [`GRANT SELECT ON ${rows},${days} TO ${who}`, ...keys,
    `GRANT EXECUTE ON FUNCTION ${fn('clinical_instant_ms(jsonb)')},${fn('devicestatus_day_of(jsonb)')} TO ${who}`];
  if (mode === 'reader') return read;
  return [...read,
    `GRANT EXECUTE ON FUNCTION ${fn('devicestatus_id_bound')}(bytea[],boolean) TO ${who}`,
    `GRANT SELECT, INSERT(tenant_id), UPDATE(tenant_id)${mode === 'restore' ? ', DELETE' : ''} ON ${lock} TO ${who}`,
    `GRANT INSERT(tenant_id,id_kind,doc,day,resend_order), UPDATE(id_kind,doc,day), DELETE ON ${rows} TO ${who}`,
    `GRANT INSERT(tenant,day,body,ids,identifiers,max_srv_modified,count), DELETE ON ${days} TO ${who}`,
    `GRANT EXECUTE ON FUNCTION ${fn('devicestatus_write()')} TO ${who}`,
    // A tenant import writes closed days already sealed (lib/tenant-archive/import.js):
    // their members take resend order from this sequence. USAGE allows nextval only;
    // UPDATE (setval) stays refused by clinical readiness.
    ...(mode === 'restore' ? [`GRANT USAGE ON SEQUENCE ${ns}.devicestatus_rows_resend_order_seq TO ${who}`] : [])
  ];
}

module.exports = { NAME, KIND, HOT_MS, build, grants, selected, names };
