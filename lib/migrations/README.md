# Operator migrations

## PostgreSQL: one schema, one ledger, plain SQL files

The multitenant PostgreSQL schema is the numbered files in
[`migrations/postgres/`](../../migrations/postgres/) (contracts C3(7) and C6(3), amended 2026-12-07).
Everything lives in schema `nightscout`; the ledger is `nightscout.schema_migrations` (name, checksum,
applied_at). The files are plain SQL: tables, indexes, functions, policies, the NOLOGIN group roles
(`0001_tenancy.sql`) and their grants (`0008_grants.sql`). A deploy creates only login roles and
their memberships in these group roles.

```sh
node bin/nightscout.js migrate status --backend postgres --connection-env OPERATOR_DATABASE_URL --direct
```

`up` applies the pending files, `check` refuses a stale schema, `status` prints JSON and exits 1 if files
are pending. The installer needs no superuser. It needs `CREATEROLE`, `CREATE` on the database, `BYPASSRLS`
(PostgreSQL lets only a `BYPASSRLS` role create one, and the seal owner is one) and the `ADMIN` option on
`pg_use_reserved_connections` and `pg_read_all_stats`, which the baseline grants. An installer that is not a
superuser is granted the roles it creates. Each file sets its own owner with `SET LOCAL ROLE`, so the
installer owns nothing but the schema ledger.

Each file runs in one transaction with its ledger row; a failed or interrupted file leaves neither. The
checksum is the SHA-256 of the file's bytes. The applied history must be a prefix of the files with equal
checksums: unknown names, drift and gaps fail every operation (`MIG_UNKNOWN`, `MIG_DRIFT`, `MIG_HISTORY`).
`status` and `check` read in a read-only transaction and never create the schema, ledger or lock; a serving
identity needs only schema `USAGE` and ledger `SELECT` to check. One session advisory lock covers `up`;
lock acquisition has a 30-second deadline and statements a 60-second server timeout (`waitMs`,
`statementTimeoutMs` for library callers, 1 to 600000). A forward change is a new numbered file; an applied
file is never edited. There is no rollback.

The connection URL must explicitly contain host, username, password and database; port defaults to 5432.
The only supported query parameter is `sslmode=verify-full` or `sslmode=disable` (default: TLS disabled).
Ambient application/PG settings are not used; credentials never go in arguments; driver errors are not
printed. `--direct` asserts a direct endpoint, not a transaction-pooling proxy. `--namespace` and
`--catalogue` are refused for PostgreSQL.

Acceptance: `tests/postgres-migrations.integration.test.js` (`NS_MIGRATION_DOCKER_TEST=1`) covers the
runner's properties and one baseline install through the CLI as a role that is not a superuser, with a
control that refuses without `BYPASSRLS`.

## MongoDB transactional operator slice

Use `--backend mongodb` with `--namespace NAME --catalogue FILE`. The URL must
name one direct writable MongoDB 5+ replica-set primary, explicit username,
password and database; only `authSource` and `tls=true|false` query options are
accepted. Use `tls=true` for verified TLS outside the disposable loopback lab.
SRV discovery, sharded clusters, secondary endpoints and standalone servers
are not supported. Direct connection is operator-attested; this does not prove
the absence of a proxy. No application connection environment is consulted.

MongoDB uses a reviewed JSON catalogue:

```json
{
  "version": 1,
  "backend": "mongodb",
  "migrations": [{
    "name": "0001_example",
    "transactional": true,
    "up": [{"collection": "samples", "filter": {"kind": "old"}, "set": {"kind": "new"}}],
    "checksum": "<sha256 of JSON.stringify(up)>"
  }]
}
```

Only idempotent `updateMany` with a nonempty scalar equality filter and scalar
`$set` fields is offered, without upsert. Keys are simple identifiers; `_id`
cannot be changed. Unknown step fields, operators, arbitrary JavaScript,
nontransactional steps and metadata-collection targets refuse. Collections
must already exist. Zero matches are valid for a resumed/already-normalized
backfill, not proof that a production catalogue targeted its intended data.
Catalogues are bounded to 1000 migrations and 100 steps per migration.
Checksums use the existing helper but do not authenticate a catalogue.
Review the catalogue, target database, counts and backup before operator use.
No actual application backfill or production catalogue ships with this slice.

One authoritative namespace must coordinate all migrations of a database;
different namespaces are independent, not mutual exclusion for the same data.
The namespace prefixes `<namespace>_migration_state` (lease/fence documents)
and `<namespace>_schema_migrations` (ledger). State initialization and empty
ledger creation are repeatable metadata setup outside migration transactions.
No index/collection creation in application data, serving boot hook or existing
migration checksum change is introduced.

**Fencing and renewal:** acquisition atomically changes the lease owner/epoch
and shared fence in a majority-journaled transaction. Server `$$NOW`, not worker
clocks, governs expiry; the epoch is retained on release. A separate serial
renewal loop extends only the same unexpired owner/epoch every lease/3.
Renewal failure is retained, prevents the next fenced step and is surfaced;
there is no silent lease reacquisition. Library options `leaseMs` (300..600000)
and `waitMs` (1..600000) default to 30000 ms. Acquisition waits/retries within
its driver transaction deadline. Network selection/connect/socket timeouts
remain separate bounds (5/5/10 seconds).

Each migration transaction first checks its lease and **writes the shared
fence**, then performs all data steps and inserts its ledger row. A takeover
must write that same fence: it cannot commit across an active fenced
transaction. A stale snapshot conflicts/retries or refuses before starting a
data command. Heartbeat writes use a separate lease document, so they do not
continually conflict with data transactions. An in-flight fenced transaction
may commit after wall-clock expiry, but only before a successor can commit its
takeover; lease expiry is not retroactive cancellation. Transactions use
snapshot reads, primary routing and majority/journaled writes, a 10-second
driver retry budget and 5-second commit bound. Long backfills need separately
reviewed bounded/chunked steps; no automatic chunking is implemented.

Data, ledger and transactional fence commit together; a process death cannot
commit data without its ledger. Completed migrations survive, and a new process
retries only the pending suffix. Driver transient/unknown-commit handling is
used inside the same bounded transaction helper. A dead worker's transaction
may retain server locks until abort/transaction expiry; its lease alone cannot
force another transaction through those locks. Production timeout/replica-set
failover acceptance remains open. This lab bounds abandoned transactions to
five seconds; it does not change production server parameters.

Status/check inspect the ledger in a snapshot transaction without writing
metadata. Drift/unknown/non-prefix history refuses; a restricted `read` role
can check but cannot run `up`. This is a compatibility helper, not serving-role
wiring. Standalone requests refuse **before metadata/data mutation**. A TTL
lease plus a pre-write check cannot atomically fence arbitrary standalone
cross-document writes: the prior lab's expiry-only lease is not adopted as
safe implementation. Safe standalone/index resumability still needs its own
reviewed operation/quiescence contract.

## Acceptance and remaining work

```sh
node_modules/.bin/mocha tests/migrations.test.js
NS_MIGRATION_DOCKER_TEST=1 NS_MIGRATION_MONGO_DOCKER_TEST=1 \
NS_MIGRATION_MONGO_IMAGE=mongo:8 node_modules/.bin/mocha --fail-zero --timeout 40000 \
  tests/migrations.test.js tests/postgres-migrations.integration.test.js \
  tests/mongodb-migrations.integration.test.js tests/nightscout-cli.test.js
NS_MIGRATION_MONGO_DOCKER_TEST=1 NS_MIGRATION_MONGO_IMAGE=mongo:5.0.32 \
  node_modules/.bin/mocha --fail-zero --timeout 40000 tests/mongodb-migrations.integration.test.js
node_modules/.bin/eslint lib/migrations lib/cli/commands/migrate.js \
  tests/migrations.test.js tests/mongodb-migrations.integration.test.js \
  tests/fixtures/migrations/mongo-worker.js
npm run test:tiers
```

The MongoDB suite owns authenticated disposable single-node replica-set and
standalone containers, random synthetic credentials delivered through
environment/stdin/IPC, loopback-only random ports, no persistent volumes and
owned worker teardown. It measures **12 checks** on MongoDB **5.0.32** and
**8.3.9** (local `mongo:8`); the combined PG/MongoDB/CLI run has **53 passing,
zero pending**. It proves renewal past two lease durations while contenders
wait, exactly one applying runner, paused stale-worker takeover, blocked
takeover across a live transaction, real SIGKILL before and after commit with
new-process retry, atomic failure rollback, immutable completed history on
retry, read-only checking, drift/history refusal and actual paused-server
outage refusal. Removing the shared fence permits a stale worker to attempt
data and fails its assertion; omitting the data session makes uncommitted
changes externally visible and fails the crash assertion. Restored code passes.
These are synthetic operator checks, not production catalogue/HA acceptance.
The tier map includes the new test file (466 files); no dependencies changed.

### Primary-process recovery and renewal-loss continuation

The same acceptance commands now execute **56 combined checks**, zero pending,
and **15 MongoDB checks** at both 5.0.32 and 8.3.9. The original 53/12 results
above describe the preceding runner slice.

An actual server pause lasting two lease durations causes an in-flight renewal
to match zero rows after expiry. Its waiting worker refuses with
`MIG_LOCK_LOST`, attempts no data, does not reacquire its epoch and leaves the
ledger empty. A new process then acquires a higher epoch and completes.
Removing the expiry predicate makes renewal incorrectly succeed and fails the
explicit matched-count assertion; restored code passes.

Two additional cases restart the owned primary container using
`docker restart --signal SIGKILL`, verifying that its host process PID changes.
One waits after an actual transactional data update but before ledger/commit;
the other waits after committed completion. The waiting worker is also killed
so it cannot replay during inspection. After reconnecting (including
rediscovery of Docker's published port), independent reads prove respectively
that uncommitted data/ledger rolled back or committed data/exact ledger row
survived. A fresh worker completes only the pending migration or does nothing
for the committed one. Removing the data session makes the uncommitted
backfill survive the primary crash without its ledger and fails the assertion.

This is abrupt **single-node primary process** recovery, not multi-member
failover, network partition, lost-disk/host/power recovery, snapshot restore,
unknown-commit-response recovery or production RPO/RTO acceptance. Same-server
journal recovery and a new client are exercised; the volume is not exported
or restored. No implementation/catalogue/checksum/serving behavior changed in
this tests-and-documentation continuation.

Remaining: MongoDB standalone idempotent/resumable steps with a demonstrably
fencing-safe renewable exclusive lease; actual reviewed migration catalogues
and baseline decisions; serving-role compatibility integration; release
catalogue authenticity; explicit rollback/export policy; direct/TLS endpoint
deployment acceptance. This foundation does not enable any of those implicitly.
