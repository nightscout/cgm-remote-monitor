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
printed. `--direct` asserts a direct endpoint, not a transaction-pooling proxy.

Acceptance: `tests/postgres-migrations.integration.test.js` (`NS_MIGRATION_DOCKER_TEST=1`) covers the
runner's properties and one baseline install through the CLI as a role that is not a superuser, with a
control that refuses without `BYPASSRLS`.

`nightscout migrate` is PostgreSQL only. A future single-site MongoDB data change brings a plain changelog
collection in its own preparatory PR.

## Acceptance

```sh
node_modules/.bin/mocha tests/migrations.test.js
NS_MIGRATION_DOCKER_TEST=1 node_modules/.bin/mocha --fail-zero --timeout 40000 \
  tests/migrations.test.js tests/postgres-migrations.integration.test.js tests/nightscout-cli.test.js
node_modules/.bin/eslint lib/migrations lib/cli/commands/migrate.js tests/migrations.test.js
npm run test:tiers
```
