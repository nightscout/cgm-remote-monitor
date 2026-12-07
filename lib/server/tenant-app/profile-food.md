# Profile and food collection ports

`profile.js` and `food.js` export storage port factories (the interface is
described in `lib/storage/ports.js`):

```js
factory({ connection, table, bus, env, source: 'v3' })
// -> { storage, intentFactory, validate(doc, op), classify(err, { read }) }
```

The multitenant composition root (`lib/server/serve/preview-domains.js`) builds
one port per collection and source and hands them out as
`ctx.storagePorts.resolve({ logical, source })`, with the PostgreSQL write
rules as `ctx.storagePorts.rules`. For the legacy wrappers it constructs a
separate port with `source: 'v1/internal'` and the shipping
`lib/server/profile` or `lib/server/food` wrapper over it. No raw driver handle
exists behind a PostgreSQL port. Use the existing API parent with the explicit
domain subset, and API2's compatibility-only inherited mount. API3 consumes the
port through the existing `Collection`.

`validate` refuses a document the storage cannot represent, and every write
through the port's step validates its documents first. `classify` answers a
failure as data: a submitted nonrepresentable document is 400, a recognized
backend outage is 503 with its code and `Retry-After`, and on the API v1 port
any other failure is 500 without its text (a refused profile query is left to
the route). API v3 keeps its own 500 for a failure the port does not
recognise. `lib/api/shared/storage-failure.js` writes the reply.

Apply the reviewed `migrations/candidates/postgres-profile-v1.json` and
`postgres-food-v1.json` catalogues through the operator migration runner, each
in its own explicit namespace. Runtime construction performs no migrations.
Pass the resulting qualified table names. The application role must be
`NOSUPERUSER NOBYPASSRLS`, must not own these tables, and needs DML privileges.
Identity keys retain ObjectId versus string kind; neither table is tenant
owner configuration.

Legacy profile ordering/pruning remains `startDate DESC, _id DESC` with the
shipping mixed-type comparisons. API3 uses its distinct `created_at`
fallback. Food's legacy unbounded lists use insertion order, including after
edits; quickpick ordering/filtering remains in the shipping wrapper.
Unknown representable JSON is stored without a field registry. The shared write intent owns the complete
transaction and announces its intent event only after commit.

`tests/tenant-rest-profile-food.integration.test.js` runs the actual legacy
parents/routers and API3 handlers against PostgreSQL/RLS, persisted authority
and credential metadata, real Vault Transit and a MongoDB differential.
It requires the explicit `NS_PROFILE_FOOD_HTTP_TEST=1` opt-in and disposable
PostgreSQL/MongoDB/Vault connection environment. The test is not runtime
admission: the integrator must mount and verify these domains explicitly.
