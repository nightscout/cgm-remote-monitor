# Legacy move runbook: flip, rollback and retire

*Operator-facing. The legacy move takes a tenant-per-pod Nightscout site into the multitenant
deployment. Design: roadmap section 4.10 (independent steps, composed by the platform).*

Each step is one idempotent call to the migration controller on the admin role's internal listener.
A call returns one receipt, `{ verb, tenant, ok, before, after, checked, next, at }`. The controller
does not order the steps and refuses none of them for being early or late. Ordering is this runbook's
job, or the job of whatever runs it: a script, a Job, a workflow, or an SRE with curl. Run the check
under each step before the next step. A step that answers `ok: false` changed nothing it could not
repeat, so fix the cause and run the same step again.

Every receipt ends with a `signals` row, and `status` returns the same signals as rows:

| signal | what it shows | not ok when |
|---|---|---|
| `route` | the side the hostname is routed to, and since when | never |
| `legacy` | the legacy worker: `active`, `inactive` or `removed` | the hostname is routed to an inactive legacy |
| `delivery` | which side delivers notifications and polls vendor sources: `{ legacy, multitenant }` | both sides deliver (`delivery on both sides`), or neither does (`delivery on neither side`) |
| `follow` | the tenant's connector following legacy: `off`, or on since when | never |
| `comparison` | the last comparison, its verdict and age | the last comparison was red |
| `follower lag` (status only, while follow is on) | the newest entry on each side and the difference | never; read the number |
| `multitenant activity` (status only) | active, paused or suspended; migration never changes it | the activity state cannot be read |

A running legacy site delivers by its own settings and polls its own vendor source (Connect,
Bridge or MMConnect). Multitenant delivers, and the connector pool polls the tenant's vendor source,
only while its delivery settings are on. `delivery on both sides` means a person may receive every
alarm twice and the vendor account is polled from two places. `delivery on neither side` means no
alarm is sent and no vendor reading arrives. Each is expected only for the moment between two steps
below.

## Setup

```sh
ADMIN=http://<admin internal address>:<port>     # the admin role's internal listener
TENANT=<tenant id>                               # lower-case UUID
SITE=https://<public hostname>                   # the site as its users reach it
LEGACY=<legacy upstream origin>                  # the legacy Deployment's own address
API_SECRET_SHA1=$(printf %s "$API_SECRET" | sha1sum | cut -d' ' -f1)   # the site's root secret, hashed
```

`nightscout admin migrate <verb> --id "$TENANT"` makes the same calls and prints the same receipt.
Every call below also works for a cohort: `POST $ADMIN/v1/migration/cohort/<verb>` with
`{"cohort": "<label>"}` or `{"tenants": [...]}`.

Before the first flip the tenant is enrolled, loaded and followed (`enroll`, `load`, `follow-on`).
Which side answered a request: a single site's status settings carry `authDefaultRoles`, a
multitenant tenant's do not.

## Flip

1. Compare. The comparator reads clinical data and settings on both sides; delivery settings are
   never compared, because multitenant has none yet.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/compare" | jq .
   ```

   Check: the comparison is clean. If it is red, repair the differing windows (the comparator's
   `repair`, or `load` with `{"window": "<from>/<to>"}`) and compare again.

   ```sh
   curl -sS "$ADMIN/v1/migration/tenants/$TENANT" | jq -e '.checked[] | select(.name == "comparison") | .detail.verdict == "clean"'
   ```

2. Route the hostname to multitenant. Legacy keeps serving until the edge applies the new
   generation, so there is no window of errors.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/route-multitenant" | jq .
   ```

   Check: multitenant answers the hostname. Repeat until it does; the edge applies the new
   generation on its next poll.

   ```sh
   until curl -sS -H "api-secret: $API_SECRET_SHA1" "$SITE/api/v1/status.json" | jq -e '.settings | has("authDefaultRoles") | not' > /dev/null; do sleep 1; done
   ```

3. Make legacy inactive (the provider's operation: scale to 0, or move its configuration out of the
   controller's watch). Its configuration and database stay.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/legacy-inactive" | jq .
   ```

   Check: legacy is inactive. Until the next step, no side delivers.

   ```sh
   curl -sS "$ADMIN/v1/migration/tenants/$TENANT" | jq -e '.checked[] | select(.name == "legacy") | .detail == "inactive"'
   ```

4. Turn delivery on: notification settings and the vendor source move to multitenant, and the
   connector pool starts polling the vendor.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/delivery-on" | jq .
   ```

   Check: exactly one side delivers, and it is multitenant.

   ```sh
   curl -sS "$ADMIN/v1/migration/tenants/$TENANT" | jq -e '.checked[] | select(.name == "delivery") | .ok and .detail.multitenant'
   ```

5. Turn follow off. Wait first if writes that reached legacy just before step 3 should still be
   carried over (one connector poll interval is enough).

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/follow-off" | jq .
   ```

   Check: every signal is ok.

   ```sh
   curl -sS "$ADMIN/v1/migration/tenants/$TENANT" | jq -e '.ok'
   ```

## Rollback

1. Turn delivery off: multitenant stops sending notifications and stops polling the vendor.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/delivery-off" | jq .
   ```

   Check: multitenant no longer delivers. Until the next step, no side delivers.

   ```sh
   curl -sS "$ADMIN/v1/migration/tenants/$TENANT" | jq -e '.checked[] | select(.name == "delivery") | .detail.multitenant == false'
   ```

2. Make legacy active. It starts delivering by its own settings, and its own vendor source polls again.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/legacy-active" | jq .
   ```

   Check: the legacy site answers on its own address.

   ```sh
   until curl -sfS -o /dev/null -H "api-secret: $API_SECRET_SHA1" "$LEGACY/api/v1/status.json"; do sleep 2; done
   ```

3. Catch up, if wanted: copy what multitenant received while it was active into legacy, once.

   Check: the catch-up's own receipt is ok (the command below exits non-zero when it is not). A
   comparison now is a signal, not a gate: a vendor-source site has pulled its vendor's readings
   again on legacy, under ids of its own.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/catch-up" | jq -e '.ok'
   ```

4. Route the hostname to legacy.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/route-legacy" | jq .
   ```

   Check: legacy answers the hostname.

   ```sh
   until curl -sS -H "api-secret: $API_SECRET_SHA1" "$SITE/api/v1/status.json" | jq -e '.settings | has("authDefaultRoles")' > /dev/null; do sleep 1; done
   ```

5. Turn follow on, to shadow legacy again for a later flip.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/follow-on" | jq .
   ```

   Check: route, legacy and delivery are ok (the comparison may be red; see step 3).

   ```sh
   curl -sS "$ADMIN/v1/migration/tenants/$TENANT" | jq -e '[.checked[] | select(.name == "route" or .name == "legacy" or .name == "delivery" or .name == "follow") | .ok] | all'
   ```

## Retire

After the flip has held for as long as the cohort's plan allows rollback (typically 24 to 72 hours),
remove legacy's configuration and data. This is the one step that refuses on the record's state:
while the hostname is routed to legacy, `retire` answers `MIGRATION_ROUTE_LEGACY`, because it would
remove the side clients are using.

```sh
curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/retire" | jq .
```

Check: legacy is removed and every signal is ok.

```sh
curl -sS "$ADMIN/v1/migration/tenants/$TENANT" | jq -e '.ok and (.checked[] | select(.name == "legacy") | .detail == "removed")'
```

## Finding problems across a cohort

`GET $ADMIN/v1/migration/status?cohort=<label>` returns every tenant's signals. For example, the
tenants whose alarms would be delivered twice:

```sh
curl -sS "$ADMIN/v1/migration/status?cohort=<label>" | jq -r '.checked[] | select(any(.detail.status[]; .name == "delivery" and .ok == false)) | .name'
```
