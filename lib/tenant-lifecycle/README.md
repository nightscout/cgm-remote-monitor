# Tenant lifecycle: export, logical restore and confirmed deletion

Explicit private-plane library. Serving roles do not expose a restore endpoint or
CLI through this module. The caller
supplies a lower-port PostgreSQL connection for a `NOSUPERUSER NOBYPASSRLS`
private role; tenant binding and forced row-level security bound data access.
Vault provider keys are never exported. A tenant's key is destroyed only as the
last step of its confirmed [deletion](#deletion).

## Export and restore

`exportTenant(connection,{tenant,sourceCommit,keyNames})` captures one
`REPEATABLE READ` snapshot of every table in `TABLES` (index.js), all in schema
`nightscout`. It preserves PostgreSQL CSV bytes for each table in `<table>.csv`. The
`manifest.json` (format version 3) records the one migration ledger, column types,
table counts, SHA-256 file digests, the original tenant and retained ciphertext key
references. Publication verifies every file before exposing the digest-named
directory. This inventory preserves typed `id_kind`, public documents, private
insertion ordinals and tenant counter floors. Secret records remain ciphertext with
recovery references, never plaintext or provider keys.

`restoreLogical(connection,artifact,{tenant,maintenanceClaim,onRow,onCommitted,now})`
is the restore: a logical reconciliation of the clinical tables. The artifact's
ledger must be a prefix of the database's. Obtain its connection and opaque claim
from the actual controller:

```js
await controller.withRestore(tenant, { artifactDigest: artifact.digest },
  async ({ connection, maintenanceClaim }) => lifecycle.restoreLogical(
    connection, artifact, {
      tenant, maintenanceClaim,
      onCommitted: summary => publishCommittedSummary(summary)
    }));
```

The controller holds A's real exclusion capability and outer DATA transaction.
Restore asserts it before effects and before returning to commit. A callback's
`quiesced:true`, a caller boolean or a lease expiry cannot replace that capability.
B has independent tenant locks and counters; this operation requests no shared
allocator reset or global write pause. See [maintenance-window.md](maintenance-window.md)
for the controller's precise cohort and failure contract.

Logical restore reconciles the union of captured and currently retained clinical
identities. Entries, treatments, devicestatus, profile, food and settings use their
existing history protocol: changed captured records receive forward `srvModified`,
missing captured records receive normal new-record server dates, and current-only
records become forward soft-deletion records. Existing changed records retain their
live `srvCreated`; unchanged public documents retain live server metadata. Clinical
fields come from the artifact. Treatments, profile and device status export each
row's relative rank. Restore inserts in that order and the destination sequence
allocates fresh values.

For entries and treatments the tenant export carries the public UUID, typed identity,
document, first-receipt time and relative rank. Restore resolves the UUID and
label strings in the destination installation. A whole-database backup also
includes the installation's physical key tables. Tenant erasure removes the
tenant's private label strings and mapping after clearing both clinical domains.

Activity has no v3 history protocol. It uses physical snapshot replacement/removal
and the controller's actual cache/socket/evaluator invalidation, preserving its
existing full-read behavior. No activity incremental-history guarantee is added.

Current access, credentials, authorization, secrets, owner configuration, checkpoints,
alarm suppression, notification outbox and private lifecycle authority/window/audit
state remain current. Logical restore does not rewind them from an old artifact.
Historical IDs hard-purged before restore and absent from both sources remain
outside the existing retained-history scope; this is not an all-time or all-client
cache convergence guarantee.

## Admission and commit boundary

A live provisioned tenant clock is required. Its floor remains authoritative and
must be valid and at least every observed current clinical `srvModified`. Restore
also refuses a live floor below the known captured clock or any captured clinical
`srvModified`; malformed or missing captured clock evidence refuses before effects.
Restore checks its current exact ledger, relation inventory, columns, forced tenant policy
and effective role privileges before effects. The private role needs schema USAGE,
clock SELECT and **column UPDATE(last_stamp)**, plus SELECT on its migration ledger.
Clock INSERT, DELETE, tenant_id UPDATE, schema CREATE, ownership and elevated roles
are refused. Provisioning that live floor is a separate operator action; an empty
or deleted tenant without a trustworthy retained clock cannot silently recreate it
from an old artifact.

Selected clinical ledgers must be current. Captured clinical ledgers must be known
reviewed prefixes. Current ordered tables additionally require exact insertion
schema/trigger/ACL and floor admission. Missing live floor, a floor behind observed
metadata, ambiguous or reassigned public identifiers, unavailable artifact ordering,
unknown schema/history semantics, foreign tenant rows and forged claims refuse.
Clone/cryptographic rehoming is unsupported. Legacy shared-identity component import
still refuses `LIFECYCLE_IDENTITY_IMPORT_UNSUPPORTED` before sequence effects.
Component-only raw import retains its separate exact/empty-target contract.

`onRow({kind,written,action})` runs within logical restore; throwing rolls back A's
data and clock/counter changes. It is not a committed notification. `onCommitted`
is registered through the controller's actual `connection.afterCommit` seam and
runs only after acknowledged outer DATA commit, before invalidation/activation.
It must not reuse the closed restore connection or require ordinary A admission
while A is suspended. Rollback and ambiguous DATA commit do not automatically
publish. Failed restore normally retains durable suspension; an uncertain commit
requires persisted-state inspection. Activation response loss may mean A is already
active. There is no automatic retry, expiry-based reopening or exactly-once
notification replay promise.

## Physical backup and deletion

Logical reconciliation advances public history metadata. The platform operator
owns whole-database backup and recovery, including private control state and the
corresponding Vault keys. A database-wide recovery point covers all tenants.

Private control relations remain outside ordinary tenant artifact data.

## Deletion

Decision `tenant-deletion-irreversible` (contracts C6(5)), in `deletion.js`, driven
by the admin REST API (`lib/tenant-registry/rest.js`, `/v1/tenants/{id}/deletions`):

- **Request** records the request (`tenant_lifecycle_requests`,
  `tenant_lifecycle_ceremony`) and pauses the site. While a site is paused, alarms
  are not computed or delivered and the site cannot be viewed; uploads are still
  stored. Nothing is erased. The time until confirmation is the grace period.
- **Cancel**, until confirmation, restores the pause state from before the request.
- **Confirm** cannot be undone. One transaction marks the request `executing` and
  suspends the site. The long-running step then takes the tenant's maintenance
  window (`maintenance-window.js`: suspend, drain writes under the restore
  generation fence), erases every tenant row of the table list in `index.js` and
  the tenant's storage dictionaries in one transaction, destroys the tenant's
  Vault key, and marks the request `executed`. The registry entry is then removed
  by `DELETE /v1/tenants/{id}`.
- **Resume.** A step that stops is resumed by confirming again: a window the step
  left suspended is reopened (`restore-resume.js`), an erase that committed is not
  repeated, and key destruction is idempotent.

There is no undo after confirmation and no retention window: the rows are gone
when the erase commits and the secrets are unreadable when the key is destroyed.
An export (`exportTenant`) is a separate, optional operator step before the
request and is not bound to the deletion. Recommission and post-deletion key
retention are retired.

Every statement of a deletion runs as the operator role restore uses: the admin
login opens sessions with `role=nightscout_operator` (`operatorSession`), which its
group role may set and from which it inherits nothing
(`migrations/postgres/0001_tenancy.sql`, `0008_grants.sql`). The window applies the
per-tenant restore-authority check to that role, so revoking `nightscout_operator`
for a tenant also refuses its deletion. The lifecycle window, the activity row and the request record
stay after a deletion.

The catalogue admits validated typed migration table descriptors, with counters
before clinical rows. Physical admission compares live
`pg_class` against the exact selected ordinary tables plus `schema_migrations`.
Unknown relations, partitions and inheritance refuse. This is a point-in-time
metadata check, not exclusion of concurrent privileged DDL: the operator must
coordinate the selected no-DDL window.

## Evidence boundary

The logical-restore source/protocol cohort has 86 passing focused tests, including
actual history-handler/cache-model, profile first-match, activity-reader and
controller commit-outcome checks. Authored missing-tombstone and stale-stamp
controls make the cache test fail; restored source passes. Protocol doubles are
not native PostgreSQL role, advisory-lock or independent-process evidence.
Native joined acceptance is pending for this capability; final full/browser/corpus
acceptance belongs to the coordinator's coherent candidate. No readiness or M6
completion claim follows from the focused source cohort.
