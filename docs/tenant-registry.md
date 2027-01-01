# The tenant registry

In registry mode the multitenant roles read their tenants from a PostgreSQL
registry instead of a tenant list in each role's configuration (decision
`tenant-registry` in the 16.0.0 release records). Tenants are created by the
admin role's provisioning operation (decision `provisioning-split`), reached
through the [operator REST API](internal-service-api.md#operator-rest-api-admin-listener)
or `nightscout admin provision`. A role configuration that selects `registry`
refuses a tenant list beside it.

## Tables

The registry tables are in schema `nightscout`, installed by the baseline
([`migrations/postgres/0007_lifecycle_registry.sql`](../migrations/postgres/0007_lifecycle_registry.sql)).
They are deployment-operational: never part of a tenant artifact, export, erase
or restore.

| Object | Holds | Access |
|---|---|---|
| `tenant_registry` | `tenant_id`, `state` (`active` or `removed`), `signing_version` | FORCE row-level security on `app.current_tenant_id`; `SELECT` granted to reader identities, which therefore see only the tenant they have bound |
| `tenant_registry_hosts` | `host` (lower-case, no port), `tenant_id`, `kind` (`alias` or `internal`) | no grant to any login role; read only by the definer functions |
| `tenant_registry_keys` | public Ed25519 verification keys per tenant (`access`, `management`, `human-data`, `human-management`) | FORCE row-level security; `SELECT` to reader identities |
| `tenant_registry_clock` | one `revision` counter | no grant; moved by a statement trigger on every change to the three tables above, in the same transaction |

Pause and suspend are not registry state: they stay in `tenant_activity`, read
per request as before.

## Database functions

Each is `SECURITY DEFINER`, `plpgsql`, owned by the NOLOGIN owner
`nightscout_owner`, with `search_path` pinned in its definition, `EXECUTE`
revoked from `PUBLIC`, and granted to the group roles listed in
`migrations/postgres/0008_grants.sql`. The functions that bind a tenant put the
caller's `app.current_tenant_id` back before they return, so no binding reaches
the caller. The reader (`lib/tenant-registry/postgres.js`) refuses an answer of
another shape than the functions return with `TENANT_REGISTRY_FUNCTION_UNSAFE`.

| Function | Returns | Executable by | Never reveals |
|---|---|---|---|
| `tenant_registry_lookup(host text)` | zero or one row `(tenant_id, state, kind)` for that exact host, of any kind (the primary key) | resolvers: api, tenant-admin and realtime | any other host, any list of hosts or tenants, prefixes or partial matches, keys or signing versions |
| `tenant_registry_revision()` | the aggregate revision, a `bigint` | resolvers and enumerators | which tenant or host changed |
| `tenant_registry_tenants(after uuid, page_size integer)` | up to `page_size` (1..10,000) active tenant ids after `after`, in id order | enumerators: evaluator and realtime | hosts, removed tenants, keys, signing versions |

The resolver reads these through one statement each; the per-tenant attributes
(signing version, public keys) are read with that tenant bound, from the
row-level-secured tables, never through a definer function.

## Lookup, cache and refresh

`lib/tenant-registry/resolver.js` keeps the `resolve(request)` contract and refusal
codes of `lib/tenant-resolution`: an unknown host is `TENANT_HOST_UNKNOWN` as with
a static list. Hosts are looked up on a tenant's first request and kept in a
bounded LRU (`maxTenants`, default 10,000) with a separate cache of at most 1,024
unknown hosts. One `tenant_registry_revision()` statement per `refreshMs` (default
2,000 ms) per process is the change signal; when it moves, every cached answer is
looked up again on its next use, so a tenant provisioned while a role runs is served
within one refresh interval plus one lookup, and a removed tenant (hosts deleted,
state `removed`) is refused within the same bound. If the poll has not succeeded
within three intervals nothing cached is used.

Evaluator and realtime follow registry revisions while running. A newly provisioned
tenant remains waiting until its settings, owned checkpoints and role resources
are prepared; bounded admission then makes it visible and schedules its first
acquisition. Failed preparation retries without requiring another registry change.
Removal hides the tenant before cancellation/drain, and a membership recheck after
preparation prevents a removed tenant from reappearing. Paused or suspended new
tenants wait without data work; independent activity reads observe their resume.
Empty registry startup is supported; static lab lists keep their existing contract.
`registry.waiting` reports pending admission in health and evaluator inspection.
The source contract and focused native controls are described in
[the D6 contract](d6-change-feed.md).

## Fixed names

Nothing per tenant is stored to find these (`lib/tenant-registry/rules.js`):

- Vault Transit keys `tenant-<purpose>-<tenant id>`, purpose `data`, `signing`,
  `access`, `management`, `human-data` or `human-management`. The purpose comes first so one role-level policy can
  use prefix globs (`path "<mount>/decrypt/tenant-data-*"`). Each role in registry
  mode has one Vault credential (`vault.tokenFile` or `vault.tokenEnv`).
- The operation-window advisory lock key: 1 + the first 62 bits of
  `sha256('nightscout-tenant-lock-v1:' + id)`, written into
  `tenant_lifecycle_windows.lock_key` at provisioning; the operation
  configuration derives it. The window row,
  read inside every transaction, remains the fence.

## Provisioning

`lib/tenant-registry/provision.js` implements the admin operation. For one tenant
(idempotency key: its id) it creates or adopts the six Vault keys, then writes in
one transaction: the registry row, hosts and public keys; the encrypted root secret
record and its audit; the legacy root reference; anonymous access `denied`; the owner
policy; access tenant and key rows; the write clock; one checkpoint row per
configured consumer; the lifecycle window (lock key by rule; lifecycle migration
`0008` adds the insert policy this needs); the activity row and audit; and the settings/operator-policy rows and settings history. The
registry row is the commit point. Subjects, roles, credentials, sessions and data
are lab priming, done through each tenant's own data API, not provisioning.


An existing tenant with the same hosts is accepted only when its required
provisioning records are present. A missing registry key, activity/settings row,
checkpoint or other required structural record returns `TENANT_PROVISION_INCOMPLETE`
(409). It never silently recreates state or issues another root secret. This check
allows settings, permissions and activity state to change after provisioning and
does not require retained audit history.

The provisioning identity can insert and read public-key registrations. Reapplying
the registry or provisioning grants removes the older direct DELETE privilege on
those registrations. Tenant removal still deletes host aliases and retains keys.

### Operator inspection, refusal and retry

`GET /v1/tenants/{id}/provisioning` (`nightscout admin inspect --id <uuid> [--json]`)
reads what the registry, the structural provisioning records and Vault hold for one
id. It reports presence only (never a key, secret, setting or credential value),
writes nothing, and answers for an id the registry does not hold, because an
interrupted provisioning leaves Vault keys and no registry entry.

The CLI validates the complete response against the published OpenAPI inspection
schema before printing its line or JSON form. Unknown closed-object fields and
invalid nested values refuse with exit 69; their values are never printed.

| `provisioning` | Meaning | `action` |
|---|---|---|
| `absent` | no registry entry, no record, no Vault key | `provision` |
| `residue` | Vault keys of an interrupted run; no registry entry and no record | `provision`: the same request adopts the keys and completes |
| `complete` | registry entry, every record, six keys of the expected type | `none` |
| `incomplete` | a record or key is missing or has the wrong shape, or tenant rows exist with no registry entry; `findings` names each (`record:<name>:missing`, `record:<name>:unregistered`, `vault:<purpose>:mismatch`, ...) | `operator`: preserve state and investigate the named findings |
| `removed` | removed from the registry | `none` |
| `unverified` | Vault could not be read (`vault.status` `unavailable` or `refused`) | `inspect-again` once Vault is reachable, or `operator` if PostgreSQL findings also require investigation |

For a registered tenant with an `operator` finding, preserve its current state and
inspect the deployment’s matching PostgreSQL and Vault backups in isolation.
A missing private key needs the original key that protects the tenant’s data.
Tenant-local clinical restore preserves the live registry and owner configuration.
Restoring the whole deployment also returns every other tenant to the backup time.
A registered provisioning retry checks PostgreSQL only and can return `existing`
when Vault has lost a key. Use `inspect` to check Vault. [Lifecycle restore guide](../lib/tenant-lifecycle/README.md)

Provisioning admits a tenant in one commit or not at all. A refused request carries
one of these codes; the tenant's id is the idempotency key, so the retry is the same
request.

| Code (HTTP) | Cause | Next step |
|---|---|---|
| `TENANT_PROVISION_VAULT_UNAVAILABLE` (503), `TENANT_PROVISION_FAILED` (503) | Vault or PostgreSQL did not answer, or the transaction did not commit (including the admin role stopping mid-request) | retry the same request; `inspect` shows `absent` or `residue` meanwhile |
| `TENANT_PROVISION_VAULT_REFUSED` (502) | Vault refused the provisioning credential (policy, expiry) | correct the credential, then retry |
| `TENANT_PROVISION_STORE_UNPREPARED` (500) | PostgreSQL reported a missing table, column, function or schema, or an insufficient privilege: the baseline is not installed or the login is not a member of `nightscout_admin` | correct the deployment, then retry |
| `TENANT_PROVISION_VAULT_KEY_MISMATCH` (409) | a Vault key with the tenant's fixed name exists with another type or as exportable; it is never adopted | operator |
| `TENANT_PROVISION_CONFLICT` (409) | the id is registered with other hosts, or a host belongs to another tenant (also the loser of two concurrent requests for one alias) | choose another alias or id |
| `TENANT_PROVISION_INCOMPLETE` (409) | the id is registered without every structural record, or tenant rows exist with no registry entry | operator; `inspect` names the records |
| `TENANT_PROVISION_LOCK_COLLISION` (409) | another tenant's lifecycle window holds this id's derived lock key | choose another id |
| `TENANT_PROVISION_REMOVED` (409) | the id was removed | choose another id |

A root secret is returned once, on `created`. If that answer is lost, the retry
answers `existing` without it.

## Suspending a tenant

A tenant is active, paused or suspended (decision `activity-is-pause-suspend`).
Owners may pause and unpause their own site; only the operator suspends and
unsuspends (decision `owner-may-pause`), and an owner can neither lift a
suspension nor pause or unpause a suspended site.

| request | CLI | answer | effect |
|---|---|---|---|
| `GET /v1/tenants/{id}/activity` | `nightscout admin activity --id <uuid>` | 200 `{ id, state, version, paused, suspended }` | none |
| `POST /v1/tenants/{id}/activity/suspend` | `nightscout admin suspend --id <uuid>` | 200, the activity after the verb | nothing runs for the site: every request (reads, the web page, uploads, sockets) is refused 423 `TENANT_SUSPENDED`, alarms are not computed or delivered, connectors stop polling |
| `POST /v1/tenants/{id}/activity/unsuspend` | `nightscout admin unsuspend --id <uuid>` | 200 | the suspension is lifted; the site returns to active, or to paused if its owner had paused it. The evaluator recomputes from current data before it publishes an alarm |
| `POST /v1/tenants/{id}/activity/pause`, `.../unpause` | `nightscout admin pause` / `unpause --id <uuid>` | 200 | the pause flag, as the owner's: while paused, uploads are stored but alarms are not computed or delivered and the site cannot be viewed |

The body is `{}` or `{ "expectedVersion": <n> }` (CLI `--expected-version <n>`).
With a version, a change is refused if the activity moved since (409
`ACTIVITY_VERSION_CONFLICT`); without one, the verb applies to the current state.
A verb that changes nothing answers the current state without a new version, so a
retry is safe. A confirmed deletion cannot be undone (decision
`tenant-deletion-irreversible`): once a tenant's deletion is confirmed (executing or
executed), `unsuspend` is refused with 409 `ACTIVITY_TENANT_DELETED` and nothing is
written; the site stays suspended. A deletion that is only requested can still be
cancelled, so it does not block an unsuspend. The activity store applies this rule
for every operator caller, not only this route. Other refusals: 404
`TENANT_NOT_FOUND`, 422 `ACTIVITY_VERB_INVALID`, 503 `ACTIVITY_UNAVAILABLE`. Each change is recorded in `tenant_activity_audit`
with authority `operator` and the admin process's actor. The admin login runs
these as `nightscout_operator` (it may `SET ROLE` to it, as for deletion); no
other grant is involved. A suspended site's users notice that the site, its data
and its alarms are gone until the operator unsuspends it; anyone who relies on
its alarms needs another way to be alerted.

## Deleting a tenant

Deletion cannot be undone once it is confirmed (decision
`tenant-deletion-irreversible`): there is no restore of a deleted tenant and no
retention window. Take an export first if one is wanted; it is not part of the
deletion.

| request | answer | effect |
|---|---|---|
| `POST /v1/tenants/{id}/deletions` with `Idempotency-Key: <uuid>` | 201, `Location`; 200 on a repeat | records the request (the key is its id) and pauses the site: from now on alarms are not computed or delivered and the site cannot be viewed; uploads are still stored. Anyone who relies on the site's alarms needs another way to be alerted |
| `GET /v1/tenants/{id}/deletions/{request}` | 200 | `phase`: `requested`, `cancelled`, `executing`, `executed`; `erased`; `failure` when a step stopped |
| `POST /v1/tenants/{id}/deletions/{request}/cancel` | 200 | until confirmation: the site goes back to how it was before the request |
| `POST /v1/tenants/{id}/deletions/{request}/confirm` | 202, `Location`; 200 once executed | suspends the site, waits for writes in flight under the restore fence, erases every tenant row, destroys the tenant's Vault key, records completion. Poll the request until `executed`. Confirming again resumes a step that stopped |
| `DELETE /v1/tenants/{id}` | 200 | after `executed`: removes host aliases and marks the registry tenant removed. Idempotent; a removed id cannot be re-provisioned |

Refusals: `TENANT_DELETION_INVALID` (422), `TENANT_DELETION_NOT_FOUND` (404), and
409 for `TENANT_DELETION_PENDING` (another request is open), `TENANT_DELETION_EXECUTED`,
`TENANT_DELETION_KEY_REUSED`, `TENANT_DELETION_CONFIRMED` (cancel after confirm),
`TENANT_DELETION_CANCELLED` (confirm after cancel) and
`TENANT_REMOVAL_REQUIRES_DELETION` (removal before `executed`). The schema is in
`lib/tenant-registry/openapi.json`.

## Human OIDC in registry mode

The API and tenant-admin roles use the registry for public verification keys and
resolve each login origin from the request's registered public alias. The origin
is `https://<alias>`; a trusted internal name or unregistered forwarded host is
not an OIDC origin. The identity provider's provisioning adapter must register
every alias callback URI, `<origin>/api/v2/oidc/callback`.

`OIDC_ACCESS_CONFIG` (or its private file) selects the registry instead of a
per-tenant key list:

```json
{
  "version": 1,
  "registry": true,
  "issuer": "https://human-issuer.example.test",
  "audiences": { "data": "human-data", "management": "human-management" }
}
```

The deployment still supplies issuer/client configuration, the cookie key and
human-store PostgreSQL identity. `OIDC_ORIGIN` is not needed in registry
mode and `OIDC_TENANT_ORIGINS` is refused. Human and headless verification
issuer/audience namespaces remain disjoint. Human signing keys are derived in
process from the deployment signing secret (`NS_SIGNING_SECRET_FILE`) per tenant
and purpose, with registry/access kids `human-data-<version>` and
`human-management-<version>`; the role refuses a registry key that is not its
derivation, and login and renewal make no Vault call. A `vault` object in this
document is refused. Cookie, CSRF, renewal and current-authority checks are unchanged.

Provider clients are cached per resolved tenant and origin, default 128 entries
(`OIDC_PROVIDER_CACHE_MAX`, 1..10,000). Concurrent discovery is bounded to the
smaller of eight or that cache bound; failed discovery is not retained. Public-key
access is materialized per tenant on demand, follows the registry entry revision,
and keeps at most the configured registry tenant-cache bound. These bounds are
resource limits, not an operating-envelope claim.

Static tenant lists are removed; every role reads its tenants from the
registry. The connector pool reads [durable connector definitions](tenant-connector.md) from
tenant settings and uses the registry as its tenant roster.


## Realtime effective settings

Registry realtime requires `tenantSettings` with its read-only connection, as API
and evaluator do. The
shared presentation reader supplies committed units, plugins and thresholds to
`readCurrent`/`readAll`; a missing or unsafe settings store refuses instead of
substituting server defaults. The current identity incorporates settings version
and effective values. Registry membership stays separate from presentation state.
