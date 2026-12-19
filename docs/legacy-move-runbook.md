# Legacy move runbook: shadow, flip, rollback and retire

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
| `state` (status only) | a label read from the facts: `enrolled`, `loaded`, `shadow`, `flipped` or `retired` | never |
| `route` | the side the hostname is routed to, and since when | never |
| `legacy` | the legacy worker: `active`, `inactive` or `removed` | the hostname is routed to an inactive legacy |
| `delivery` | which side delivers notifications and polls vendor sources: `{ legacy, multitenant }` | both sides deliver (`delivery on both sides`), or neither does (`delivery on neither side`) |
| `follow` | the tenant's connector following legacy: `off`, or on since when | never |
| `comparison` | the last comparison, its verdict and age | the last comparison was red |
| `load` | the last load: when, the values the loader refused, and what failed | the last load was partial or failed |
| `follower lag` (status only, while follow is on) | the newest entry on each side and the difference | never; read the number |
| `multitenant activity` (status only) | active, paused or suspended; migration never sets or changes it | the activity state cannot be read |
| `last step` (status only) | the last step run on the tenant and whether its receipt was ok | never; read it |
| `running` (status only, while a step runs) | the step running on the tenant in this admin process, and since when | never; read it |

`status` reads the committed record and does not wait for a running step, so a cohort's status
answers while a long history load runs: tenants already loaded show `loaded`, the loading one shows
its previous state with `running`. Changing steps on one tenant still run one at a time.

A running legacy site delivers by its own settings and polls its own vendor source (Connect,
Bridge or MMConnect). Multitenant delivers, and the connector pool polls the tenant's vendor source,
only while its delivery settings are on. The flip makes the new side active before the route moves
and deactivates the old side after it, so between those steps both sides deliver: a person may get a
duplicate alarm for a few minutes, never a missing one, and the vendor account is polled from two
places. The checks below expect that transient. `status` still reports it as `delivery on both
sides`, so the cohort query at the end finds any tenant left that way.

## Setup

```sh
ADMIN=http://<admin internal address>:<port>     # the admin role's internal listener
TENANT=<tenant id>                               # lower-case UUID
PUBLIC_HOST=<public hostname>                    # as the site's users reach it
SITE=https://$PUBLIC_HOST
COHORT=<cohort label>                            # the wave this tenant moves in
LEGACY=<legacy upstream origin>                  # the legacy Deployment's own address
SOURCE=<loader source reference>                 # for example mongodb-tenant:<name> or rest:<name>
API_SECRET_SHA1=$(printf %s "$API_SECRET" | sha1sum | cut -d' ' -f1)   # the site's root secret, hashed
```

`nightscout admin migrate <verb> --id "$TENANT" --url "$ADMIN"` makes the same calls, prints the
same receipt as one JSON line, and exits non-zero when the step is refused. Which side answered a
request: a single site's status settings carry `authDefaultRoles`, a multitenant tenant's do not.

## Shadow

1. Enroll: provision the tenant with the site's root secret, import its roles and subjects (and the
   tenant's connector subject, which connectors write as) and apply its clinical settings. The
   tenant starts active, as any newly provisioned tenant does; enroll carries no activity state
   from the legacy site and refuses an `activity` field (`MIGRATION_INPUT_INVALID`).

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/enroll" -H 'content-type: application/json' \
     -d "{\"hostname\": \"$PUBLIC_HOST\", \"legacyUpstream\": \"$LEGACY\", \"source\": \"$SOURCE\", \"cohort\": \"$COHORT\"}" | jq -e '.ok'
   ```

2. Load the history. The step runs the loader, then advances the tenant's generation through the
   restore maintenance window, so serving roles rebuild from the loaded rows. `{"window":
   "<from>/<to>"}` replaces the tenant's records inside that window only.
   - A source below MongoDB 4.4 loads over the REST adapter (`rest:` sources). Over REST, a record
     without a readable time is not fetched, so it is not counted or listed anywhere.
   - A partial import is accepted: the values the loader refused are listed, and the receipt says
     `ok: false`. The list stays in `status`, under the `load` row.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/load" | jq .
   ```

   Check: the load is complete, or its refused values are known and accepted.

   ```sh
   curl -sS "$ADMIN/v1/migration/tenants/$TENANT" | jq -e '.checked[] | select(.name == "load") | .ok or (.detail.refused > 0 and .detail.failed == ["transform"])'
   ```

3. Turn follow on: the tenant's connector follows legacy, reading as legacy's own reader subject
   and writing as the tenant's connector subject.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/follow-on" | jq -e '.ok'
   ```

   Check: follow is on.

   ```sh
   curl -sS "$ADMIN/v1/migration/tenants/$TENANT" | jq -e '.checked[] | select(.name == "follow") | .detail.on'
   ```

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

2. Turn delivery on: multitenant becomes active (notification settings, and the connector pool
   starts polling the vendor source). Nothing is routed to it yet.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/delivery-on" | jq -e '.ok'
   ```

   Check: multitenant delivers. Until step 4 legacy delivers too: `delivery on both sides` is expected here.

   ```sh
   curl -sS "$ADMIN/v1/migration/tenants/$TENANT" | jq -e '.checked[] | select(.name == "delivery") | .detail.multitenant'
   ```

3. Route the hostname to multitenant. Legacy keeps serving until the edge applies the new
   generation, so there is no window of errors.

   A site the provider had stopped (for example for billing) is suspended first, like any
   tenant the operator stops, so that routing it does not bring it back: run
   `nightscout admin suspend --id "$TENANT" --url "$ADMIN"` (or `POST
   $ADMIN/v1/tenants/$TENANT/activity/suspend` with `{}`) before this step, for that site
   only. Its users then see the suspended refusal (423 `TENANT_SUSPENDED`) instead of the
   stopped site, and nothing runs for it until the operator unsuspends it.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/route-multitenant" | jq -e '.ok'
   ```

   Check: multitenant answers the hostname. Repeat until it does; the edge applies the new
   generation on its next poll.

   ```sh
   until curl -sS -H "api-secret: $API_SECRET_SHA1" "$SITE/api/v1/status.json" | jq -e '.settings | has("authDefaultRoles") | not' > /dev/null; do sleep 1; done
   ```

4. Make legacy inactive (the provider's operation: scale to 0, or move its configuration out of the
   controller's watch). Its configuration and database stay.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/legacy-inactive" | jq -e '.ok'
   ```

   Check: only multitenant delivers now.

   ```sh
   curl -sS "$ADMIN/v1/migration/tenants/$TENANT" | jq -e '.checked[] | select(.name == "delivery") | .ok and .detail.multitenant'
   ```

5. Turn follow off. Wait first if writes that reached legacy just before step 3 should still be
   carried over (one connector poll interval is enough).

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/follow-off" | jq -e '.ok'
   ```

   Check: every signal is ok.

   ```sh
   curl -sS "$ADMIN/v1/migration/tenants/$TENANT" | jq -e '.ok'
   ```

## Rollback

The mirror of the flip. It ends with delivery off; to shadow again for a later flip, run `follow-on`
from the shadow section.

1. Make legacy active. It starts delivering by its own settings, and its own vendor source polls
   again.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/legacy-active" | jq -e '.ok'
   ```

   Check: the legacy site answers on its own address. Until step 4 multitenant delivers too:
   `delivery on both sides` is expected here.

   ```sh
   until curl -sfS -o /dev/null -H "api-secret: $API_SECRET_SHA1" "$LEGACY/api/v1/status.json"; do sleep 2; done
   ```

2. Catch up, if wanted: copy what multitenant received while it was active into legacy, once.

   Check: the catch-up's own receipt is ok (the command below exits non-zero when it is not). A
   comparison now is a signal, not a gate: a vendor-source site has pulled its vendor's readings
   again on legacy, under ids of its own.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/catch-up" | jq -e '.ok'
   ```

3. Route the hostname to legacy.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/route-legacy" | jq -e '.ok'
   ```

   Check: legacy answers the hostname.

   ```sh
   until curl -sS -H "api-secret: $API_SECRET_SHA1" "$SITE/api/v1/status.json" | jq -e '.settings | has("authDefaultRoles")' > /dev/null; do sleep 1; done
   ```

4. Turn delivery off: multitenant stops sending notifications and stops polling the vendor.

   ```sh
   curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/delivery-off" | jq -e '.ok'
   ```

   Check: route, legacy and delivery are ok (the comparison may be red; see step 2).

   ```sh
   curl -sS "$ADMIN/v1/migration/tenants/$TENANT" | jq -e '[.checked[] | select(.name == "route" or .name == "legacy" or .name == "delivery") | .ok] | all'
   ```

## Retire

After the flip has held for as long as the cohort's plan allows rollback (typically 24 to 72 hours),
remove legacy's configuration and data. `retire` does not check the route; whether a hostname still
routes to legacy is the edge's concern, so check it first.

Check: the hostname is routed to multitenant and only multitenant delivers.

```sh
curl -sS "$ADMIN/v1/migration/tenants/$TENANT" | jq -e '[.checked[] | select(.name == "route") | .detail.to == "multitenant"] + [.checked[] | select(.name == "delivery") | .ok and .detail.multitenant] | all'
```

```sh
curl -sS -X POST "$ADMIN/v1/migration/tenants/$TENANT/retire" | jq -e '.ok'
```

Check: legacy is removed and every signal is ok.

```sh
curl -sS "$ADMIN/v1/migration/tenants/$TENANT" | jq -e '.ok and (.checked[] | select(.name == "legacy") | .detail == "removed")'
```

## Batches: list, run, inspect, next

A wave runs as bash pipelines over a list. Collect the tenants into a file, run one step for every
tenant in a batch with `xargs -P N`, inspect the receipts and the status table, then move to the
next step or batch. Each step takes one tenant, prints its receipt as one JSON line and exits
non-zero when refused, so `xargs` exits non-zero when any tenant's step was refused.

Collect a cohort's tenants, one id per line:

```sh
curl -sS "$ADMIN/v1/migration/status?cohort=$COHORT" | jq -r '.checked[].name' > batch.txt
```

Run one step for the batch, four tenants at a time, keeping every receipt:

```sh
xargs -P 4 -I{} nightscout admin migrate delivery-on --id {} --url "$ADMIN" < batch.txt > receipts.jsonl || echo "some steps were refused"
```

Inspect: the refused steps, then the table (tenant, state, active side, follower lag, comparison
and its age in seconds, whether the last receipt was ok):

```sh
jq -c 'select(.ok == false) | {tenant, verb, failed: [.checked[] | select(.ok == false) | .name]}' receipts.jsonl
nightscout admin migrate status --tsv --url "$ADMIN" < batch.txt
```

Retry a refused step for the tenants it names, or remove them from the list before the next step.

## Finding problems across a cohort

`GET $ADMIN/v1/migration/status?cohort=<label>` returns every tenant's signals. For example, the
tenants that deliver on both sides (expected only inside a flip or rollback that is still running):

```sh
curl -sS "$ADMIN/v1/migration/status?cohort=$COHORT" | jq -r '.checked[] | select(any(.detail.status[]; .name == "delivery" and .ok == false)) | .name'
```
