# Runtime and database support (next release)

Nightscout requires **Node 22.24.0+ within Node 22, 24.24.0+ within Node 24, or 26.15.0 and later** (`^22.24.0 || ^24.24.0 || >=26.15.0`). Prereleases are excluded. The package manifest is authoritative; the startup guard checks that same range before loading application configuration or starting services.

## December 2026 Node.js security updates

The [December security releases](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases) fix a crash in Node.js HTTP/2 file responses and several TLS certificate validation issues. Exposure depends on which features your deployment uses and where it handles TLS. Nightscout v16 enforces the same minimum versions on every site, including sites behind a reverse proxy.

Upgrade both the build and application runtimes to at least [22.24.0](https://nodejs.org/en/blog/release/v22.24.0), [24.24.0](https://nodejs.org/en/blog/release/v24.24.0) or [26.15.0](https://nodejs.org/en/blog/release/v26.15.0) on the corresponding Node.js release line before deploying v16. Sites that installed only the October security patches must update again.

Nightscout excludes Node 20, 23 and 25. The `>=26.15.0` range continues to allow later stable majors. Confirm compatibility before adopting a new major.

Node 24 LTS is recommended for new source installations. `.nvmrc` selects 24.24.0, and the NodeSource setup helper selects the 24 line; verify the installed patch. Both Docker stages use `node:24.24.0-alpine`; source deployments can still use patched Node 22 under the package's runtime policy. Update those pins as newer security releases arrive, rebuild images, and redeploy existing containers: changing this repository does not patch a running process. npm 10 or newer remains required; CI separately validates npm 12 on Node 24.

## Upgrade and rollback

**Check every running runtime before upgrading.** Sites on an older patch of Node 22, 24 or 26, or on Node 20, 23 or 25, must upgrade. A floating major tag or hosting selector does not prove the deployed patch is fixed.

1. Record the running Nightscout commit/image digest, Node version, npm version, environment configuration, and deployment settings. Retain the previous application artifact and take a normal database backup. Keep API_SECRET and browser origin unchanged so credentials and local settings remain valid.
2. For source deployments, upgrade Node **before** installing this Nightscout release. With nvm, run `nvm install` and `nvm use` from the checkout to select its patched `.nvmrc` version; verify `node --version` meets the package range. A major selector is not proof of the actual installed patch. Rebuild native dependencies with a fresh `npm ci`; do not reuse node_modules from another Node version.
3. Build and start in staging using the same configuration and a representative database copy. Check authenticated uploads, profile/treatment reads, both glucose units, chart interactions, notification acknowledgements/snoozes, and two disconnect/reconnect cycles. Compare startup and post-GC memory under matched workloads before claiming improvements.
4. For Docker, retain the old digest, rebuild with `docker build --pull` against the patched base image, and redeploy the resulting image. Confirm the actual runtime with `docker run --rm IMAGE node --version`, then exercise application startup with the deployment's MongoDB configuration.
5. Roll back by deploying the recorded previous commit/artifact or image digest and its previous runtime/configuration. For a source rollback, run `npm ci` under that release's supported Node version. This change performs no database migration; do not restore an old database over new user data merely to roll back the runtime policy.

Do not deploy this release to a host that cannot provide a supported runtime in **both build and execution** environments.

### Live browser connections

The dashboard can connect to its own origin by default. For an external web
viewer that uses live updates, set `SOCKET_ALLOWED_ORIGINS` to the viewer's
origin before upgrading. For example, a viewer at
`https://viewer.example.org:8443/dashboard` needs `https://viewer.example.org:8443`.
Separate multiple entries with commas. Include the scheme and any non-default
port. Paths, trailing slashes, wildcards and `null` cause startup to fail.
Restart after changing the list. Trust only sites that should be able to
connect with the permissions your instance grants, including anonymous read.

The rule applies to polling and WebSocket connections on the dashboard,
alarm and storage channels. HTTP API CORS settings are separate. Native clients
that omit Origin still use the usual permissions. A browser page opened
directly from a file can send a null origin. Serve that page from a trusted
HTTP or HTTPS site instead.

Behind a reverse proxy, preserve Origin and the public Host including the
port. When rewriting the host or terminating TLS, overwrite X-Forwarded-Host
and X-Forwarded-Proto with the public host and scheme at the trusted edge.
Restrict direct backend access. Nightscout uses the existing `TRUST_PROXY`
policy to decide whether to use forwarded values. With `TRUST_PROXY=false`,
it uses the direct connection. Check a live dashboard update and reconnect
each external viewer before deploying widely.

Some proxies replace the host with an internal or regional name and send
no X-Forwarded-Host. On HTTPS pages the browser itself reports a request
to the page's own site in `Sec-Fetch-Site`, and Nightscout accepts it, so
the dashboard keeps working on these sites without extra settings. Pass
that header through unchanged and never set it on behalf of a browser.
Browsers do not send it on plain-HTTP pages or in some older releases;
there Nightscout needs the public host and scheme, as described above.

### API v3 settings and followers

On new and upgraded sites, `GET /api/v3/settings/{identifier}` now requires
`api:settings:admin` by default. Existing tokens and records stay in place.
Glucose and treatment permissions are unchanged.

Before upgrading, check each follower that loads app settings. The standard
AAPSClient 4.0.0 paired role includes this permission. Read-only and manually
configured clients with settings read access alone receive HTTP 404 for
individual settings. AAPSClient 4.0.0 treats this as no document available
and can continue syncing device status. These clients will no longer
receive updated settings. Tokens with neither permission receive HTTP 403.
Verify settings refresh, glucose and treatments after reconnecting. Use the
client's pairing workflow where appropriate. Only grant `api:settings:admin`
to a client trusted with **all** saved settings, including the list, history
and live updates. Site-wide admin rights are unnecessary.

With the client's token, check `GET /api/v3/status`. The `r` in
`apiPermissions.settings` means the client can read a document by identifier.
An empty or missing value means no settings operations are advertised.
A client with `cu` can create and update settings but cannot read them.

For temporary compatibility, set `API3_SETTINGS_STRICT_READ_ENABLED=false`
(or `off`) and restart. This affects every client on the site. Anyone with
settings read permission can then read a document if they know its identifier.
Search, history and socket permissions stay unchanged. Remove the override and
restart once dependent clients are ready.

### Meal uploads through API v3

Save the `identifier` returned by `POST /api/v3/treatments` and use it for
edits. Without an identifier, v16 distinguishes insulin-only, carbs-only and
combined `Meal Bolus` records from the same device at the same millisecond.
A numeric zero counts as an omitted amount. Changing an amount from one
nonzero value to another keeps the same ID.

Adding insulin to a carbs-only upload or setting the insulin in a combined
upload to zero changes which record an ID-less POST targets. It can create a
second record and count the carbs twice. To edit the original, send its ID.
After that edit, keep using the same ID. If a v16 meal kept its original
generated ID and the components have changed, an ID-less replay of the old
body is refused. A unique replay matching the edited amounts and compatible
uploader details returns the original ID without writing a duplicate.
After a soft delete, a retry with that ID leaves the record deleted by
default. A retry matched by a server-generated ID can revive a treatment.

There is no migration. Nightscout checks the v15 generated ID before looking
for live API v1 meals without identifiers. If several v1 meals match the time
and components, an ID-less retry can still match one by amount and uploader
identity. For example, with 20 g and 30 g stored, retrying 20 g can return
the 20 g record's ID with HTTP 200. Neither record changes, even if the
retry includes new notes. Send an explicit ID for corrections.

**An ambiguous meal is not saved.** A 25 g upload in that example, two
indistinguishable matches or a shared legacy ID result in HTTP 400 with no
record ID. Nightscout preserves the original rows. Search the server logs
for `Ambiguous meal upload` and use the treatment time in UTC to find
the entry. This time may be much earlier than the failed upload.
When admin notifications are enabled, the “Meal upload needs review” notice
stays visible until the server restarts. Repeated notices are grouped.
Compare the uploader's history with the stored meals. If a correction is
needed, verify which record it belongs to before editing it.

AAPS 4.0.0 [logs the failed upload](https://github.com/nightscout/AndroidAPS/blob/4.0.0/plugins/sync/src/commonMain/kotlin/app/aaps/plugins/sync/nsclientV3/NSClientV3Plugin.kt#L1077-L1092)
and [continues its bolus or carb queue](https://github.com/nightscout/AndroidAPS/blob/4.0.0/plugins/sync/src/commonMain/kotlin/app/aaps/plugins/sync/nsclientV3/DataSyncSelectorV3.kt#L159-L265)
after this 400. The next sync does not automatically retry the skipped item.
An uploader also needs `api:treatments:update` to deduplicate an upload.
With create permission alone, a matching upload returns HTTP 403 before
the ambiguity check reports an error. AAPS can stop the affected queue
until the permissions are corrected.
Other clients may handle errors differently.

**Rolling back to 15.0.9** leaves v16 IDs in the database. A retry without
an ID can insert a duplicate because v15 only uses the time fallback for
records without an identifier. A second component can then overwrite that
new duplicate. Before replaying queued uploads, compare them with stored
records and use the existing IDs wherever possible.

## Deployment validation and release gate

Maintainer direction on 2026-09-08 assigns actual production hosting, vendor
accounts and device testing to the maintainer after automated branch completion.
The [completion evidence](test-specs/modernization-completion.md) records automated
results separately; no live host or physical-device pass is implied.

Ordinary CI tests the Node edges (22.24.0 and latest 26) and the MongoDB edges (5.0 and 8.0) on the diagonal, 22.24.0 against 8.0 and 26 against 5.0, plus the newest pair (26 against 8.0.29), with the two transitional required lanes (24/6 and 22/6). Tests that need no database run on both Node edges. A weekly extended run tests every pair. Every browser engine runs once on Node 26. MongoDB 4.4 remains unsupported and has no CI lane. Manual extended validation adds the other patched Node floors/latest aliases against both MongoDB edges and all browsers. See [CI coverage and manual release checks](../CONTRIBUTING.md#ci-coverage-and-manual-release-checks). Boundary tests reject the previous release on each Node line through both server entry points and the public boot API. MongoDB 5/6 remain supported during the migration but are upstream end-of-life; use MongoDB 7.0 or 8.0 for new deployments. Docker PR checks build and smoke-start the pruned image on native amd64 and arm64 runners.

The following remain release checks until a maintainer records actual host evidence. Updating selectors alone does **not** establish hosted compatibility:

- **Azure / Windows:** `azuredeploy.json` now selects `~24`. In the target App Service/Kudu environment, confirm this runtime is available and resolves to Node 24.24.0 or later within Node 24 in both build and execution environments, then verify deployment, build, and application startup. Set `SCM_COMMAND_IDLE_TIMEOUT=300`. The Azure script now installs locked build dependencies with `npm ci --include=dev`, builds in postinstall, and prunes with `npm prune --omit=dev --ignore-scripts`; validate that complete path on the target host before release. Do not assume legacy Windows versions in external tutorials are supported.
- **Heroku:** verify the buildpack resolves the engine range, builds with development dependencies, prunes correctly, and starts with persistent configuration. Record buildpack/stack versions and an upgrade/rollback exercise.
- **Source and development:** verify a clean locked install and production startup, development/HMR startup, and upgrade/rollback with the same saved configuration and browser storage. The Linux setup helper selects NodeSource 24; validate it on the deployment's supported distribution.

No deployment platform is retired by this change. An unavailable or unverified platform remains a release blocker until validated or explicitly retired in a separate reviewed decision. Keep this release notice linked from the next published release notes.

## MongoDB support during modernization

**MongoDB 4.4 and earlier are retired from Nightscout support.** Nightscout supports MongoDB 5.0 through 8.0: 5.0.32+ within the 5.0 series, 6.0.27+ within the 6.0 series, and MongoDB 7.0 and 8.0. CI tests the edges of that range, 5.0 and 8.0. This is a transitional compatibility policy, not a claim of upstream security support: MongoDB 4.4 reached end of life on February 29, 2024; 5.0 on October 31, 2024; and 6.0 on July 31, 2025. See the [official lifecycle schedule](https://www.mongodb.com/legal/support-policy/lifecycles).

Existing single-site 4.4 installations retain best-effort compatibility outside the supported CI matrix. The [identifier index](architecture/write-intent.md#the-unique-index-on-identifier) uses a different key direction from the API v3 lookup index so both can coexist on 4.4. This requires no startup version query, extra database permissions for version detection or automatic database upgrade.

### Docker Compose default in Nightscout 16.0.0

The bundled `docker-compose.yml` now selects **mongo:6.0.27**, replacing the
**mongo:5.0.32** default shipped through 15.0.9. MongoDB 5 remains supported during
migration; changing the example default does not require externally managed
MongoDB 5 deployments to upgrade immediately.

For an existing Compose deployment, this is a database major-version upgrade,
not just a Nightscout image update. Back up and rehearse against a restored copy
before recreating the Mongo service. Follow MongoDB's standalone 5-to-6 upgrade
procedure (or the matching replica/sharded procedure), including the required
5.0 feature compatibility version before starting 6.0. Retain the existing
`NS_MONGO_DATA_DIR`/data mount; do not delete the data directory or volume.
Verify Nightscout reads, uploads, profiles and settings after the upgrade before
raising FCV to 6.0. An application rollback does not downgrade MongoDB or FCV;
use the documented database recovery procedure and your verified backup.

See MongoDB's [archived 6.0 standalone upgrade procedure](https://github.com/mongodb/docs/blob/v6.0/source/release-notes/6.0-upgrade-standalone.txt)
and [legacy documentation](https://www.mongodb.com/docs/legacy/). The existing
MongoDB end-of-life and final upgrade/restore validation gates above still apply.

The [owned upgrade and recovery rehearsal](test-specs/database-upgrade-recovery.md)
now verifies successive MongoDB 5→6→7→8 standalone upgrades and fresh-volume
restoration of the original and final backups with the actual Nightscout
application. It is automated fixture evidence, not validation of a deployment's
backup or topology. Deployment rehearsal remains maintainer-owned.

Before deploying the modernization release on a database currently running 4.4:

1. Record the database version, feature compatibility version (FCV), topology, authentication settings, Nightscout artifact and configuration. Take a consistent backup and verify restoration into an isolated environment.
2. Follow MongoDB's topology-specific upgrade procedure. In-place upgrades must proceed through successive major releases; do not point a newer major's container image directly at a 4.4 data volume. Review each intermediate release's compatibility changes and FCV requirements. Use MongoDB's [archived documentation](https://www.mongodb.com/docs/legacy/) for 4.4/5/6 and the [7.0 upgrade guidance](https://www.mongodb.com/docs/manual/release-notes/7.0-upgrade-standalone/) for the subsequent path; replica sets and sharded clusters have different procedures.
3. Rehearse the database upgrade independently of the Nightscout upgrade using a representative restored copy. Verify authenticated uploads, entries/treatments/profiles, indexes, stable identifiers, timezone/unit behavior, and supported Loop/Trio/AAPS clients. Retain results for the final release gate.
4. Keep application rollback and database rollback separate. Reverting Nightscout does not undo database binary or FCV changes. Agree a recovery plan using MongoDB's documented downgrade restrictions and the verified backup; account for writes made since that backup.

MongoDB 7.0 and 8.0 are the maintained releases to use for new deployments. Retiring 5/6 requires a separate support decision and release notice; 5.0 remains the floor CI tests. Database upgrade/restore evidence is required before final promotion of #8605. No production database is changed by this PR.


## MongoDB AWS credentials in the driver migration candidate

The driver migration preserves existing `MONGODB-AWS` connection strings by
adapting URI credentials to a credential provider. URI credentials and session
tokens retain precedence over `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and
`AWS_SESSION_TOKEN`; those variables remain available as fallbacks. Nightscout
does not change those environment variables. Instance/container metadata
credentials use the AWS SDK when no static access key is configured.

The AWS credential-provider package is included in the production dependency
set because the new driver requires it. Ordinary MongoDB client construction
loads no AWS SDK modules. Live Atlas IAM/role verification is still a release
gate; local challenge/metadata tests do not establish a deployment's IAM access.
For application rollback, restore the driver, URI parser, SOCKS and AWS SDK
manifest/lockfile plus the connection adapter together. No database binary,
FCV or stored-data migration is performed by this adapter.

## API v1 profile uploads

Profile POST requests still accept a single object or an array of objects.
Malformed entries and batches above 10,000 records now return HTTP 400 before
any profiles are stored. Split larger profile imports into smaller requests.

## MongoDB query filters

This release rejects `$where`, `$function` and `$accumulator` when used to
submit JavaScript through Nightscout database queries. Replace such filters
with supported comparison or logical operators. Explicit
literal values containing these names remain data. Profile filter requests
rejected by this validation return HTTP 400 with an explanatory message;
other profile storage failures return a generic HTTP 500.

### Regular expression filters

Nightscout 16 checks API v1 `$regex`, v1 `/pattern/flags` and API v3 `$re` filters
by default. No database migration is needed. Before upgrading, check custom reports
and uploader queries against the following rules.

- Send one string per pattern, up to 512 characters. Prefer a simple character
  class such as `[A-Za-z]+`. The check uses JavaScript regex syntax and can refuse
  MongoDB-specific syntax. It rejects nested quantifiers, backreferences, more
  than 25 quantifiers and repeated alternatives unless they are demonstrably
  disjoint single characters. With the case-insensitive `i` flag, use a
  character class such as `[SM]+` in place of a repeated choice like `(S|M)+`.
  The server-generated patterns for `/times` and `/slice` keep their separate
  expansion checks.
- API v3 accepts regex filters on the fields below, both directly and inside
  `filter_parameters`. Other comparison operators keep their existing field rules.
- For `created_at$re`, Nightscout converts date literals to UTC. A date such as
  `2026-01-10` matches midnight UTC. To match the whole UTC day, use an anchored
  prefix such as `^2026-01-10`.

| Collection | Fields supporting `$re` |
| --- | --- |
| All | `identifier`, `app`, `device`, `created_at`, `dateString`, `subject`, `modifiedBy`, `notes` |
| entries | `type`, `direction`, `units`, `sensor`, `transmitterId` |
| treatments | `eventType`, `enteredBy`, `profile`, `reason`, `glucoseType`, `units`, `foodType`, `insulinType`, `pumpType`, `pumpSerial`, `carbType`, `glucoseUnits` |
| food | `name`, `category`, `subcategory`, `unit`, `type`, `brand` |
| profile | `defaultProfile`, `startDate`, `units`, `timezone` |
| devicestatus | `uploader.name`, `pump.status.status`, `loop.name`, `loop.version`, `openaps.suggested.reason`, `openaps.enacted.reason` |
| settings | `name` |

For custom text fields, set a comma-separated list of exact paths such as
`API3_REGEX_EXTRA_FIELDS=entries.vendor.model,devicestatus.vendor.label` and restart.
Each path applies only to its named collection. Wildcards are ignored. This setting
grants no read permissions.

HTTP 400 means the filter was refused. Check the field and simplify the pattern
before retrying. HTTP 503 with `Query took too long` means MongoDB stopped the
query. Narrow the date range or use an equality filter. The default MongoDB time
limit for user regex queries is 5,000 ms (`MONGO_USER_REGEX_MAX_TIME_MS`).
At most two such queries run at once in a process
(`MONGO_USER_REGEX_MAX_CONCURRENT`); another answers HTTP 503 with
`Retry-After: 1` straight away, and a client should retry after a pause.
Only the flags `i` and `m` are accepted on a pattern; any other flag is refused
with HTTP 400.
Screening cannot predict every query's cost. If an existing report needs a
temporary exception, `QUERY_REGEX_REFUSE_UNSAFE=false` (or `off`) disables
complexity screening site-wide. The length, field and time limits still apply.

### Count and slice storage permissions

The legacy `/api/v1/count/:storage/where` and `/api/v1/slice/:storage/...`
routes now require `api:treatments:read` or `api:devicestatus:read` when that
storage is selected, in addition to the existing `api:entries:read` gate.
An entries-only token can no longer read those other collections through these
routes. Grant the specific additional read permission to clients that need it.
Entries reads and the existing unknown-storage fallback remain unchanged.

### Slice responses use the requested collection

Type-only treatment/device-status slice requests no longer return entries-cache
records. These requests now read the selected collection. Entries slices keep
their existing cache path; selected-storage permission requirements still apply.

## Legacy Dexcom bridge retirement

The local `share2nightscout-bridge` engine is removed in favour of Nightscout
Connect's Dexcom Share source. Deprecated legacy overrides no longer select an
old engine: `DEXCOM_BRIDGE_USE_LEGACY`, its Azure prefix, and legacy extended
settings cannot re-enable it; if `DEXCOM_BRIDGE_USE_LEGACY` is still set,
Nightscout logs that it is ignored. MiniMed is retired separately, below.

| Existing setting | Connect setting/behavior |
| --- | --- |
| `BRIDGE_USER_NAME` | Fallback for `CONNECT_SHARE_ACCOUNT_NAME` |
| `BRIDGE_PASSWORD` | Fallback for `CONNECT_SHARE_PASSWORD` |
| `BRIDGE_SERVER=US` | Fallback `CONNECT_SHARE_REGION=us` |
| `BRIDGE_SERVER=EU` | Fallback `CONNECT_SHARE_REGION=ous` |
| Custom `BRIDGE_SERVER` hostname | Fallback `CONNECT_SHARE_SERVER` |
| No server override | Connect's default US endpoint |
| `BRIDGE_INTERVAL`, `BRIDGE_MAX_COUNT`, `BRIDGE_FIRST_FETCH_COUNT`, `BRIDGE_MAX_FAILURES`, `BRIDGE_MINUTES` | Retired; Connect owns polling, backfill and retries |

Complete legacy credentials enable `CONNECT_SOURCE=dexcomshare` when no source
is selected. Explicit Connect credentials, region and server take precedence.
Incomplete legacy credentials do not enable Connect. Prefer explicit Connect
settings going forward and remove obsolete BRIDGE settings after validation.

Connect currently supports one source per instance. Complete BRIDGE credentials
alongside a different CONNECT_SOURCE now produce an actionable configuration
error without starting either ingestion source. Select Dexcom Share, or arrange
separate Dexcom ingestion and remove the obsolete BRIDGE credentials; the
application must not silently discard either configured feed.

Rehearse the switch using owned nonproduction data. Verify region/custom server,
authentication, repeated uploads, backfill and duplicate handling. Connect marks
new entries with device `nightscout-connect` rather than `share2`. There is no
bulk history rewrite, but overlapping backfill updates matching readings,
including their device field, while preserving database identifiers. Do not run old and new ingestion simultaneously.
Private TLS endpoints must have certificates trusted by the Node runtime; the
legacy engine's certificate-verification bypass is not retained.

Rollback requires a previous Nightscout artifact with the legacy engine plus
its known configuration; flipping the removed override cannot restore
it. Retaining an old artifact does not resolve the legacy TLS defect. No MongoDB
binary/FCV or schema change is part of this retirement.


## Legacy MiniMed mmconnect retirement

The local `mmconnect` plugin and `minimed-connect-to-nightscout` package are
retired in favour of Nightscout Connect. Add `connect` to `ENABLE`, then configure:

```text
CONNECT_SOURCE=minimedcarelink
CONNECT_CARELINK_USERNAME=<CareLink account username>
CONNECT_CARELINK_PASSWORD=<CareLink account password>
CONNECT_COUNTRY_CODE=<two-letter country where the account was created>
CONNECT_CARELINK_REGION=eu
```

Use `us` instead of `eu` for the US service. `CONNECT_CARELINK_SERVER` can select
a custom endpoint; preserve an existing explicit setting. Carepartners following
a patient can set `CONNECT_CARELINK_PATIENT_USERNAME` explicitly.

Complete legacy `MMCONNECT_USER_NAME` and `MMCONNECT_PASSWORD` values are accepted
as a migration convenience, with explicit Connect settings taking precedence.
Legacy `MMCONNECT_SERVER` values EU/US (case-insensitive) map to eu/us; a custom
server maps to `CONNECT_CARELINK_SERVER`. You must supply `CONNECT_COUNTRY_CODE`:
a service region is not an account country. No replacement starts if that value
is missing, and the whole site shows an error page naming the settings to
add; the `CONNECT_*` settings are read only when `connect` is in `ENABLE`. After validating ingestion, remove obsolete MMCONNECT variables.

Connect supports one configured source. Legacy MiniMed credentials alongside a
different Connect source, or alongside legacy Dexcom credentials, produce a boot
error rather than silently starting only one feed. Select the intended Connect
source and remove obsolete credentials, or migrate the additional feed to a
separately configured uploader before upgrading.

`MMCONNECT_INTERVAL`, `MMCONNECT_MAX_RETRY_DURATION`, `MMCONNECT_SGV_LIMIT`,
`MMCONNECT_VERBOSE` and `MMCONNECT_STORE_RAW_DATA` no longer control ingestion.
Connect uses its own scheduling, session refresh and retry behavior. It does not
continue the old optional `carelink_raw` storage feature. Existing database
records and historical glucose/pump data are not deleted or rewritten.

This branch pins nightscout-connect `0.1.0`, which contains commit
`c962a13fee9a7a5ca160ab5e3fb231d35cadf294`: the logging fix from upstream PR #64 and
the data fixes from #65.
Provider operation labels replace raw credential, cookie, token and patient-data
logs. CLI capture output and other providers are outside that logging fix.

Before release, validate the actual account/service region, authentication,
session refresh, glucose timestamps/trends, pump battery/reservoir/IOB, duplicate
handling across cutover and reconnect behavior. Owned configuration/logging
fixtures do not prove live CareLink compatibility. Retain the previous release
artifact and configuration plus a database backup for rollback; do not run both
local engines against the same feed. Never downgrade MongoDB as a proxy for an
application rollback.


Connect may backfill older glucose readings instead of applying the retired
engine's 20-minute stale-response cutoff. Measurement timestamps are preserved;
old pump status must not be relabelled with fetch time. The pinned data fix also
preserves valid readings when trend metadata is absent or mismatched, restores
legacy nested IOB/uploader fields and avoids repeated status across cutover.
Device identifiers change from `connect-<family>` to
`nightscout-connect://minimedcarelink/<family>`; filters that match the old device
name need updating. Owned regression fixtures cover these changes; verify actual
account/device behavior before release.

## Updated timezone rules

The modernization candidate updates Moment Timezone to 0.6.3 with IANA timezone
data 2026c. Local clock labels and profile-zone conversion can change where that
data corrects historical rules or models new clock policies. Stored UTC timestamps
are not rewritten by the dependency update.

Affected zone groups include Morocco/Western Sahara, Alberta-related aliases,
British Columbia, Moldova and historical Baja California. The
[IANA release notes](https://github.com/eggert/tz/blob/2026c/NEWS) describe the
modeled changes. The package's aliases follow their linked canonical zones;
this is not an independent guarantee of current policy for every alias region.
Verify the configured profile timezone and relevant local-time displays when
upgrading an affected installation.

Server timezone data includes historical corrections; the existing browser
bundle retains only 2015–2035 data. This update does not broaden that browser
range or resolve the separately tracked spring-DST schedule-selection issue.
Application rollback restores the previous timezone rules without rewriting
stored timestamps. See the [validation scope](test-specs/moment-timezone-refresh.md).
