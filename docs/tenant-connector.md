# Durable tenant connector sources

*Contributor-facing configuration contract for the multitenant preview. The
single-site connector driver and existing static lab configuration remain supported.*

The tenant registry owns tenant membership and public aliases. A tenant's connector
sources are D15 configuration beside the tenant settings
(`nightscout.tenant_connector_sources`), distinct from the raw DATA `settings` domain.
Endpoint and credential values remain in the existing encrypted tenant-secrets
component; definitions contain only three secret-reference IDs.

## Storage and operator resource

The baseline (`migrations/postgres/`) holds `tenant_connector_sources`, with forced
tenant row security. Sources have a stable `(tenant_id, source_id)`, monotonic
generation, enabled/deleted flags, collections, credential kind and three
references. The table is part of the tenant lifecycle: export, deletion and
deployment backup include it. Original-tenant clinical reconciliation preserves
current nonclinical configuration, as it does settings and authority. The table
is not deployment-operational inventory.

The admin listener exposes the resources in the [operator OpenAPI description](../lib/tenant-registry/openapi.json):

- `GET /v1/tenants/{id}/connector-sources` pages sources with `after` and `limit` (1..1,000).
- `GET /v1/tenants/{id}/connector-sources/{source}` reads one definition.
- `PUT` to that source creates or updates with `{ifGeneration, enabled, connector}`.
  Zero selects creation; otherwise the generation must match. An identical retry
  returns `existing`, without a revision change.
- `DELETE` with `If-Match: "<generation>"` writes a disabled tombstone. Matching
  retries are idempotent. A later explicit update can recreate the source at its
  current tombstone generation.

`connector` has `collections` (a nonempty unique subset of `entries`, `treatments`,
`devicestatus`, `profiles`), `sourceCredentialKind` (`token` or `api-secret`), and
`sourceEndpoint`, `sourceCredential`, `writeCredential` (distinct secret-reference IDs).
An optional `sourceKind` names the source driver: absent or `nightscout` is the Nightscout source
above; `dexcomshare`, `linkup`, `glooko` and `minimedcarelink` are nightscout-connect's vendor
sources (queue `LMOVE-VENDOR-SOURCES`), with `sourceCredentialKind: login`. For a vendor source
`sourceEndpoint` holds the vendor server origin (`https`, no path; its host must be on the operator
allow-list, as must any host the driver itself reaches, for example a LibreLinkUp region), and
`sourceCredential` holds a JSON object of exactly that vendor's login fields: `dexcomshare`
`{accountName, password}`; `linkup` `{username, password, patientId?}`; `glooko` `{email, password,
timezone?}`; `minimedcarelink` `{username, password, countryCode, patientUsername?, languageCode?}`.
Any other `sourceKind` is refused with `CONNECTOR_SOURCE_KIND_REFUSED` (422). A wrong vendor
credential shows in the connector inspection read as status `refused`, code
`CONNECTOR_SOURCE_AUTH_FAILED`. `minimedcarelink` is refused with `CONNECTOR_SOURCE_PROXY_UNSUPPORTED`
on a member that has an egress proxy, because the driver's cookie session does not work behind one.
The referenced secrets must exist under the requested tenant's RLS binding. Secret
values never pass through this resource; they enter through the write-only secret resource
below. Source responses contain references, not decrypted values.

## Secret entry (write-only)

`PUT /v1/tenants/{id}/secrets/{ref}` with `{"value": "..."}` on the admin listener (decision
`connector-secret-entry-admin`). The admin role's provisioning identity encrypts the value with the
tenant's data key and stores the record and one `encrypt` audit row in one transaction, under the
tenant's row binding and the shared tenant maintenance lock. `ref` is `connector-` plus 1..118 of
`[A-Za-z0-9_-]`; the value is 1..4096 bytes. Answers: 201 `{id, ref, outcome: "created"}`; 409
`TENANT_SECRET_EXISTS` (a reference is never replaced; rotation is a separate act); 409
`TENANT_SECRET_REQUIRES_ACTIVE`; 404 `TENANT_NOT_FOUND`; 422 `TENANT_SECRET_INVALID`. The value is never
returned or logged, and no other caller writes secret records for connectors.

The admin's `connectorSources` and the vcpool role receive the deployment's native selection
(`lib/server/serve/deployment-settings.js`): definition writes admit the lifecycle window with it.

Admin configuration adds:

```json
{
  "connectorSources": {
    "connectionEnv": "NS_CONNECTOR_CONFIG_WRITER_PG",
    "operator": { "principal": "deployment-operator", "consumer": "admin" }
  }
}
```

The writer's login is a member of `nightscout_admin` and the reader's of
`nightscout_vcpool` (`migrations/postgres/0008_grants.sql`). The writer can inspect secret-reference IDs but cannot
read ciphertext, alter clinical rows or write the clinical clock. Configuration
updates use the existing shared tenant maintenance lock and require its current
active phase inside the same transaction. The CAS and one registry revision
increment commit together. This adds no work to clinical data writes.

The admin listener stays on the private operator plane. Definition resources are
not mounted on DATA, owner or component-private listeners.

## Registry-mode worker

The role builds this configuration from its [settings](multitenant-settings.md)
(`NS_VCPOOL_API_URL`, `NS_VCPOOL_ALLOW_HOSTS`, the Vault token file):

```json
{
  "registry": { "maxTenants": 10000, "refreshMs": 2000 },
  "definitions": {
    "connectionEnv": "NS_CONNECTOR_CONFIG_READER_PG"
  },
  "maxTenants": 10000,
  "maxSources": 10000,
  "vault": { "address": "https://vault.example.test/", "mount": "transit", "tokenFile": "/run/vault/token" }
}
```

Existing API destination, secrets/activity identities, source host allowlist,
cycle/poll/retry timing and egress proxy settings are still required. A registry configuration
refuses a tenant list.

Normal refresh reads one registry revision. A changed revision triggers bounded
pages of registry tenant IDs and tenant-bound source definitions; no full tenant
scan runs on an unchanged tick. A complete stable-revision snapshot replaces the
old snapshot atomically. Failed refresh stops new requests until recovery; cached
configuration expires after three refresh intervals without a successful poll.
`maxSources` bounds configured source state (default 10,000; maximum 100,000), and
`maxTenants` bounds registry enumeration (set it explicitly for larger cohorts).

Multiple sources for a tenant stay on the same tenant-hashed `vcpool` member.
Source generations, additions and removals refresh without restarting the role.
The destination Host comes from the tenant's first public alias, through
`tenant_registry_alias(uuid)`: a narrowly granted, pinned definer that requires the
argument to match the caller's tenant binding. The adapter admits its exact body,
owner and settings and refuses a version change before calling it.
Vault data/signing key names follow the existing registry rule.

A connector decrypts its references when it is built, not on every poll, as a
single site reads its settings at start (decision
connector-nightscout-source-single-site-parity); each decrypt writes one secrets
audit row. A stored reference never changes value: a new value is a new
reference in a new source generation or environment version, which discards the
built connector, as do ineligibility and a credential or setup refusal; the next
poll builds it again. An unchanged source keeps its driver bookmark/session. Before every actual
source or output request, the worker rechecks the current source generation and
activity eligibility. Paused tenants keep polling; suspended, removed or disabled
sources send no new requests. An already transmitted request retains its ordinary
bounded in-flight/uncertainty semantics. Source host allowlists, redirect refusal,
member egress policy and the `nightscout-connect` driver are unchanged.

Connector inspection protocol version 2 adds optional `sourceId` and `definitionGeneration` fields
per work item and a `configuration-refused` status. These are private operational
metadata; they are not new clinical output or delivery guarantees.


Upgrade connector-inspection clients and the vcpool listener together. Version 1
clients refuse against the version 2 listener; there is no fallback that strips
source identity or configuration-refusal state. Other private service versions
and legacy client data contracts are unchanged.
