# Explicit multitenant API preview

**Beta in Nightscout 16**, included for preview and feedback; this contract may change.

`nightscout multitenant api` runs the existing tenant credential exchange and
PostgreSQL collection APIs using Vault Transit. It is configured by
[environment settings and mounted secret files](../multitenant-settings.md):

```sh
NS_VAULT_ADDR=https://vault.example.test:8200 NS_SECRETS_DIR=/run/ns-config \
API_HOSTNAME=127.0.0.1 API_PORT=1337 nightscout multitenant api
```

This page covers the `api` role. The other roles are listed in the
[settings reference](../multitenant-settings.md). An unknown role refuses with
exit 64. Missing or invalid configuration and failed database readiness refuse with exit 78 before
listening. Listener startup failure exits 1. No fallback runs `single` or MongoDB.
`nightscout single` and the single-tenant headless test server are unchanged.

## Configuration version 1

The following is a synthetic **shape**, not a provisioned deployment. Unknown
fields are rejected. The file contains environment variable **names**, never
database URLs, passwords, roots, access tokens or Vault tokens.

```json
{
  "version": 1,
  "postgres": {
    "connectionEnv": "PREVIEW_APP_PG",
    "readinessConnectionEnv": "PREVIEW_CHECK_PG"
  },
  "vault": {
    "address": "https://vault.example.test",
    "mount": "transit",
    "timeoutMs": 5000
  },
  "resolution": { "trustProxy": "false" },
  "tenants": [
    {
      "id": "11111111-1111-4111-8111-111111111111",
      "aliases": ["one.example.test"],
      "vault": {
        "tokenEnv": "PREVIEW_VAULT_ONE",
        "encryptionKey": "tenant-one-data",
        "signingKey": "tenant-one-signing",
        "signingVersion": 1
      }
    }
  ]
}
```

Provision the named credentials through the process environment. References
are exact uppercase environment names, not shell expressions or values from
another config file. They never fall back to `DATABASE_URL`, `API_SECRET` or
Mongo settings. Vault token references are consulted on each provider call;
this is not a token issuance/renewal service. Separate tenants require separate
key names and token references. The operator must supply genuinely scoped
Vault policies; the process cannot infer a token's effective policy from its
name.

Use explicit PostgreSQL connection URLs with host, user, password and database;
the only supported URL option is `sslmode=verify-full` or `sslmode=disable`.
Use verified TLS for remote databases. Readiness and serving use the same host,
port and database. Every table is in schema `nightscout`. API3 flags use the shipping `lib/api3/const.json` defaults, separately per tenant;
process-wide single-tenant API3 overrides do not configure tenants. Each tenant
may supply `settings` and `extendedSettings`: only the typed display allowlist
and the typed plugin settings in `lib/server/tenant-app/environment.js`
(`EXTENDED`) are copied. Database, provider and other process values cannot
enter this client-facing environment.

`extendedSettings` takes the same plugin settings a single site reads from
`<PLUGIN>_<SETTING>` environment variables, keyed by plugin name with the
setting name camel-cased as the single site produces it, as JSON values of the
declared type. For example, the stale-data alarm ("Stale data, check rig?") is
off for a tenant, as it is on a single site, until the operator sets
`{"timeago": {"enableAlerts": true}}` for that tenant. The pump, loop,
OpenAPS, xDrip-js, upbat and site/sensor/insulin/battery age alerts are enabled
the same way. Each tenant's values apply to that tenant only. Plugin
credentials (Pushover, Maker, Loop push, connector and bridge accounts) and the
database-size settings are not carried; in the first preview these settings are
operator-supplied and are not on the owner settings surface.

A tenant's status route and realtime status frame report
`"devicestatus": {"advanced": true, "days": 1}` when the operator leaves them
unset, as a single site does. An operator may set `devicestatus.advanced` (a
boolean) and `devicestatus.days` (1 or 2) per tenant. `advanced` selects how
the browser merges device status in delta frames, as on a single site; a removed
device status reaches the browser in a full frame (`delta:false`). `days: 2` keeps loading
two days of device status, as before.

The default remains API3 entries only. To opt into the implemented collection
ports, add these top-level fields:

```json
{
  "domains": ["entries", "treatments", "devicestatus", "profile", "food", "activity", "settings"],
  "legacy": true,
  "context": true
}
```

`domains` must be a unique explicit list containing `entries`. `legacy: true` requires
all six legacy domains because its real shipping dataloader snapshot reads
entries, treatments, devicestatus, profile, food and activity. `context: true`
adds tenant-safe status, verification and discovery routes. The legacy selection
also admits the shipping v2 properties, ddata-at and summary GET/HEAD/OPTIONS
handlers over a request-local snapshot and sandbox. Properties and ddata retain
the shipping entries **and** treatments read checks; the complete ddata response
includes secondary profile, food, device and activity fields under that inherited
permission boundary. Summary retains the shipping `api:*:read` wildcard check;
separate concrete collection grants do not imply that permission. Property
computation runs the enabled shipping property setters only. Notification and
connector phases, the background evaluator and realtime remain separate work.

The listener reuses `API_HOSTNAME`/`API_PORT` (including the existing lowercase
and `CUSTOMCONNSTR_` aliases), then `HOSTNAME`/`PORT`; absent settings default
to `127.0.0.1:1337`. An explicit empty `API_HOSTNAME` binds every interface.
This preview listener is HTTP. Keep a direct listener on an operator-controlled
network; external HTTPS termination requires the explicit canonical mode below.
No Express proxy-trust setting authenticates a proxy.

For disposable loopback development only, `vault.allowInsecureLoopback: true`
permits HTTP to loopback Vault. It does not permit non-loopback HTTP or disable
TLS certificate verification.

### Tenant resolution and the edge

One rule (decision `deployment-ingress-peer-list-trust`, amended 2026-12-17):
`Host` selects the tenant among every name it registered, public names (kind
`alias`) and the internal name an operator's lookup chain sends (kind
`internal`) alike. `resolution.trustProxy` is the deployment's `TRUST_PROXY`, the
single-site setting with the single-site rules (`lib/server/client-ip.js`), and it
is required: a multitenant role does not start without it (`false` when nothing
sits in front of the role). From a peer it does not trust, `X-Forwarded-Host` and
`X-Resolved-Tenant` refuse the request. From a trusted peer they never select: a
forwarded host that names another tenant, or an asserted id that differs, refuses
(`TENANT_SELECTOR_CONFLICT`); a forwarded host no tenant registered is ignored.
A tenant may register any number of names. Multitenant keeps no copy of an
operator's public names: behind a lookup chain it holds the internal name, plus a
public login name where a tenant uses OIDC (an `alias` is the only kind a login
origin may use).

Trusting a peer is an operator decision: the edge must enforce tenant routing,
clear forwarded headers from its own untrusted clients, and keep clients from
reaching the listener directly.

## Operator preparation and readiness

Startup never creates roles, schemas, keys, tenants or grants and never runs
`migrate up`. The operator installs the baseline in
[`migrations/postgres/`](../../migrations/postgres/) with `nightscout migrate up
--backend postgres` ([`lib/migrations/README.md`](../../lib/migrations/README.md));
schema migration does **not** import tenant identities or roots. The baseline
creates schema `nightscout`, its one ledger, the NOLOGIN group roles and their
grants.

The deployment creates the logins and grants each the group role of its
process: the api's serving and readiness logins are members of
`nightscout_api`. A serving login must not be SUPERUSER or BYPASSRLS; start-up
refuses one that is. Before the listener binds, the role checks read-only that
the applied ledger is the exact checksummed prefix this release expects. Every
tenant table has enabled **forced** RLS. Do not reuse the installer's
credential for serving.

Each configured stable tenant UUID must already have legacy credential config,
an encrypted root record at its explicit reference, and current authorization
config. Preserve imported stable subject IDs, shipping token prefixes, exact
current names and effective grants. A missing current display name is not
fabricated: exchange and subject writes refuse, while an otherwise authorized
GET remains possible. Provisioning is not atomic activation or a general
credential importer.

Readiness measures ledger currency, the serving identity and these local
reference/config presences. It does **not** decrypt every root, prove provider
key/token availability, or certify all tenant data. Invalid/dangling provider
bindings and outages fail closed at request time with sanitized 503 responses.
Recovery is checked on subsequent requests, not hidden by an availability cache.

The API's private process capability is restricted to configured tenants,
their fixed provider keys, current legacy root references and
decrypt/sign/verify operations. It cannot encrypt/reveal or be selected
by client principal/consumer strings. Current data grants are read on every
operation; exchanged eight-hour credentials do not freeze grants. Anonymous
writes are never enabled.

## Serving and stopping

The credential exchange remains
`GET /api/v2/authorization/request/:accessToken`. Explicitly selected domains
mount actual shipping handlers:

| Surface | Admitted capabilities |
|---|---|
| API3 entries, treatments, devicestatus, profile, food, settings | create, read/search, replace, patch, logical/permanent delete and history |
| Legacy v1 and actual inherited v2 entries | read/current/model/format, POST/object/array/resend/preview, DELETE and count/slice/echo/time helpers |
| Legacy treatments, devicestatus, profile, food, activity | their existing collection handlers and supported mutations; no invented entries PUT/PATCH or API3 activity |
| Optional context | legacy status/verifyauth, v2 permissions/trie, API3 version/status/lastModified and root `/api/versions` |

Unknown collections and methods refuse; owner/operator management paths remain
unmounted (404). Public query semantics are not extended to arbitrary MongoDB
features. The PostgreSQL compiler still refuses unrepresentable predicates,
sorts and read options. Legacy entries time helpers translate only their
bounded literal pattern grammar; this is not general PCRE support. Existing
shipping preconditions and error envelopes remain in the handlers.

Legacy authentication runs after shipping body parsers and consumes selected
body credentials before writes. Presented invalid credentials never become
anonymous. Every protected mutation reads current persisted grants and exact
subject names. v1/v2 storage, API3 collections, clocks and snapshot frames are
tenant-local. Snapshot reads use the genuine shipping loader and caches;
partial snapshots fail. Tenant data-size statistics sum only RLS-visible
documents. Attribution of shared physical index pages is unmeasured, so
`indexSize` is omitted rather than replaced by a database-wide number or zero.

Use a configured Host and tenant credential when probing data. The generic
`healthcheck --role api` version probe is for the single-tenant headless app;
this preview does not expose a global unauthenticated version route.

SIGTERM/SIGINT close the existing listener boundary and all acquired PG pools.
Partial initialization and bind failures close acquired resources. The existing
10-second shutdown bound remains; in-flight connections can be closed rather
than drained. Vault uses per-call bounded HTTP requests and no owned background
provider worker. Tokens, keys and root plaintext are not printed in diagnostics.

This is an explicit static-config preview, not production HA, durable tenant
registry, owner/operator administration, automatic provisioning, realtime,
evaluation, connector actors or the complete multitenant platform.

## Optional PostgreSQL write-clock prototype

The explicit `writeClock: true` configuration field selects the write clock
(`nightscout.tenant_write_clock`). Omitting the field preserves the existing
preview behavior. This prototype is awaiting real-database acceptance; enabling
it is not a claim of production replica readiness or measured throughput.

Before starting any enabled writer, provisioning creates one
`tenant_write_clock` row per configured tenant. Its
`last_stamp` must be at least the ceiling of the largest valid stored
`srvModified` across every configured domain (zero if none). Quiesce writers
during initial provisioning or offline import/reseeding. Serving performs no DDL,
tenant insertion, or floor repair. Startup refuses missing or stale rows and
unsafe privileges using read-only checks.

Grant the serving identity schema `USAGE`, table `SELECT`, and column
`UPDATE(last_stamp)` only on this clock table. Retain forced tenant RLS; serving
must not own the table, bypass RLS, update `tenant_id`, insert, delete, truncate,
or create objects. The separate readiness identity needs schema `USAGE` and
read-only access including `schema_migrations`; it receives no mutation grants.

The data transaction locks its tenant clock row, assigns server times from the
larger of requested JavaScript wall time and the next persisted floor, and
commits the data and final floor together. The tenant lock is held through
commit. Nested data writes join that clock context; logical events publish only
after the outer commit. Authorization still happens before the handler: waiting
for this lock is not a session-expiry or revocation barrier. This clock does not
provide a durable event outbox or exactly-once delivery.

All concurrent participating writers must use this protocol. Mixed enabled and
old writers, raw operator writes, and the bulk-import path bypass it and are
outside its guarantee. Existing multirow soft deletion can assign one timestamp
to several rows; this prototype does not promise unique row timestamps across
history page boundaries. Hard deletion creates no history tombstone. Shared-pool
contention, tenant progress, ingestion latency, and commit-order visibility
remain to be measured with the dedicated integration proof.

## Reproduce the executable acceptance

With Docker available and dependencies installed:

```sh
set -a
. tests/ci.test.env
set +a
ulimit -n 64000
TZ=UTC TEST_SHUFFLE_SEED=41574423920 TEST_ENV_FILE=/dev/null \
NS_MULTITENANT_PREVIEW_PROCESS_DOCKER_TEST=1 \
node node_modules/mocha/bin/mocha.js --require ./tests/hooks.js --timeout 120000 --exit \
  tests/multitenant-preview-process.integration.test.js
```

The opt-in suite provisions its own synthetic PostgreSQL 16 and pinned Vault
containers on random loopback ports, prepares schemas and roots explicitly,
then launches **`bin/nightscout.js multitenant api` as an actual child process**
from outside the package. Credentials exist only in process environments or
memory. It checks two-tenant exchange/POST/read/search, persistence across
restart, explicitly selected domains through legacy/API3 handlers and real
snapshots, overlapping tenant IDs, cross-version reads/history, metadata,
foreign credentials, current revocation, provider outage/recovery,
direct/canonical trust refusal, prebind readiness and privilege rejection, late
failure cleanup and signal shutdown. Its owned files, children, pools and
containers are removed on teardown.
