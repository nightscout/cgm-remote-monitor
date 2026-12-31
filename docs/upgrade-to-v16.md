# Upgrading Nightscout from 15.0.9 to 16.0.0

Choose your application version and database version separately. **The v16 Compose example changes MongoDB from 5.0.32 to 6.0.27 on the same data directory.** An existing site can update Nightscout while keeping its current database server.

## Before you deploy

1. Record the running app version, image digest or Git commit, Node version, configuration, MongoDB version, feature compatibility version (FCV), topology and data directory. Keep credentials in your secret store. Keep the old application image available.
2. Make a consistent backup using your database provider's procedure. Restore it to a separate test database. Compare readings, treatments, profiles, counts and indexes. For a standalone server, stop writers for a consistent dump. See the [MongoDB backup and restore guide](https://www.mongodb.com/docs/manual/tutorial/backup-and-restore-tools/).
3. Rehearse on that copy with outbound notifications and live importers isolated. Verify both upgrade and rollback before scheduling the cutover. Avoid two importers writing to the same site.
4. Check each uploader and [external web viewer](#check-live-browser-connections) before cutover. A dashboard that loads can still be showing old readings.
5. Review [alarm snooze limits](#check-alarm-snoozes) and plan to reload each dashboard after upgrading.

### Check the runtime

For source and hosted installs, verify the Node version at build time and in the running app. Nightscout requires at least 22.24.0 within Node 22, 24.24.0 within Node 24, or 26.15.0 on the Node 26 line. Use a supported patched release. Node 20 can no longer start Nightscout. The Docker build and `.nvmrc` select 24.24.0.

For source installs, select the runtime before running `npm ci --include=dev`. The build needs the development dependencies. Run `npm prune --omit=dev` only after the browser bundles have been built. Confirm the production build completes and starts after pruning. On Azure App Service for Windows, check the [Node version setting](https://learn.microsoft.com/en-us/azure/app-service/configure-language-nodejs) and confirm both `node --version` in Kudu and `process.version` in the application meet the minimum. A setting of `~24` alone cannot confirm the patch version. Check the actual runtime after a restart on every hosting platform.

### Check hosted readiness

For a single-site deployment, run **one Nightscout application process**. Keep the replica
count at one and avoid overlapping old and new processes during a rollout.
Multiple viewers can connect to that process. Using the same MongoDB database
does not synchronise alarm snoozes or in-memory caches across processes.

For a load balancer or Kubernetes readiness probe, request `GET /api/health` at the final HTTPS address. No token is needed. Require HTTP 200 and `{"status":"ok"}`. Check the probe against the running instance and allow for startup time. A redirect alone does not establish readiness.

A boot error, missing database or failed ping returns HTTP 503 and `{"status":"unhealthy"}`. Check the application logs and database connectivity. Restarting Nightscout does not fix a database outage; restore database access first. The probe cannot tell whether glucose uploads, live updates or notifications are working. Verify those separately.

If a log collector shows colour escape codes, check for `FORCE_COLOR` first. An explicit setting takes precedence. Remove it and set `NO_COLOR=1` or `NODE_DISABLE_COLORS=1` for plain Nightscout log prefixes.

### Beta features

Nightscout 16 includes two beta features for preview and feedback. **You do not need either to upgrade, and both stay off unless you turn them on.** The code they share with ordinary sites is in use on every site, so the checks in this guide apply whether or not you try them.

| Feature | What to know |
| --- | --- |
| [Sign-in through an identity provider (OIDC)](oidc-sign-in.md) | Turned on by `oidc` in `ENABLE`. Wrong or missing settings stop the site from starting; remove `oidc` to recover. Keep the API secret working. Leave `OIDC_FALLBACK_ROLES` unset or read-only; a role there that allows more than reading also stops the site from starting. |
| [Multitenant roles](../README.md#multitenant-roles-nightscout-multitenant-beta) | A separate PostgreSQL deployment for organisations that run many sites. Not yet recommended for sites people rely on for alarms. An ordinary site is not converted by upgrading. |

Try them on a test site, not your only site. Settings and behaviour may change in later releases. Please report what you find in the [issue tracker](https://github.com/nightscout/cgm-remote-monitor/issues), without keys, tokens or health data.

## Choose a database path

| Starting point | Deployment steps |
| --- | --- |
| Existing Compose database, app-only upgrade | Keep the current `mongo.image` and volume mapping. Set `nightscout.image` to the desired published version or digest. Check the rendered service images with `docker compose config --images`. With MongoDB already running, run `docker compose pull nightscout` then `docker compose up -d --no-deps nightscout`. Verify the database image and mount stayed the same. |
| Existing MongoDB 5.0 standalone, upgrading the database too | Check the [MongoDB 5 to 6 prerequisites](https://github.com/mongodb/docs/blob/v6.0/source/release-notes/6.0-upgrade-standalone.txt), including FCV 5.0. Stop application writes, shut down the server cleanly and follow the standalone procedure. Select `mongo:6.0.27` in Compose, retaining the exact data mount. Verify logs, data and FCV before restarting Nightscout. Treat raising FCV as a separate decision after validation. On Docker Compose, follow [check before moving to MongoDB 6](#compose-database-check-before-moving-to-mongodb-6). |
| Existing MongoDB 6, 7 or 8, or externally managed database | Keep the operator's database version and connection settings for the app upgrade. Use your topology's procedure for a separate server upgrade. Never point the example's older binary at a newer data directory. |
| Existing 4.4 installation | Single-site compatibility is best effort outside the supported test matrix. Follow the vendor's successive major upgrades, first 4.4 to 5.0, then 5.0 to 6.0, then 6.0 to 7.0 and 7.0 to 8.0 as needed. Check the prerequisites and FCV at every step. Keeping your 4.4 server and updating only Nightscout is also possible. On Docker Compose, see [check before moving to MongoDB 6](#compose-database-check-before-moving-to-mongodb-6). |
| New deployment | Use an empty data directory and a supported MongoDB release. The example uses 6.0.27. MongoDB 5 and 6 are past upstream support. Choose a release still supported by its vendor within the Nightscout support matrix. Replace example secrets and hostnames before starting. |

The operator chooses the database image directly in Compose. No new Nightscout setting is required. Preserve the existing Compose project and the resolved host path for `/data/db`, including any `NS_MONGO_DATA_DIR` override. Moving the Compose file can change the meaning of a relative path. If an existing database looks empty, stop writes and check the mount first.

See [database support and version-specific steps](runtime-upgrade.md#mongodb-support-during-modernization) for supported patch levels, Atlas authentication and upgrade references.

### Compose database: check before moving to MongoDB 6

This section is for you if you run the database with this project's
`docker-compose.yml` (the `mongo` service on your own server) and you are changing
it to `mongo:6.0.27`. The v16 `docker-compose.yml` selects that image, so
replacing your old file with the new one makes this change.

**You are not affected if:**

- you keep your current `mongo` image line and update only Nightscout. This
  includes an unchanged MongoDB 4.4 server: Nightscout 16 works with it as best
  effort. The problem below is only about upgrading the database server itself;
- your database is run by a provider such as MongoDB Atlas, or is a separate
  server that `docker-compose.yml` does not manage;
- you are starting a new, empty site.

**What the problem is.** MongoDB stores a setting with your data called the
*feature compatibility version* (FCV): the MongoDB release the data is set up
for. Installing a newer MongoDB does not change it. MongoDB 6 starts only if the
FCV is 5.0 or higher. Nightscout's `docker-compose.yml` used MongoDB 4.4 up to
version 15.0.7. If your database was first set up with it, the FCV is probably
still `4.4`, even if you now run MongoDB 5.0.32. Your data is not damaged if you
miss this, but the database will not start until you fix it.

**Before you start**

- While the database or Nightscout is stopped, Nightscout shows no readings and
  sends no alarms, to you or to followers. Keep another way to see glucose and
  get alarms, such as the sensor's own app or receiver, and tell your followers.
  If you are not sure how to stay safe without Nightscout, ask your care team.
  This is not medical advice.
- Run the commands in the folder that holds your `docker-compose.yml`. A warning
  that `version` is obsolete is harmless.
- The commands assume your database is named `nightscout`, as in the example's
  `MONGO_CONNECTION`. If yours ends in another name, use that name.

#### 1. Check your FCV

While the database runs MongoDB 4.4 or 5.0:

```sh
docker compose exec mongo mongo --quiet --eval 'printjson(db.adminCommand({getParameter: 1, featureCompatibilityVersion: 1}))'
```

The answer contains `"version" : "4.4"` or `"version" : "5.0"`. With `5.0`, you
do not need step 3. Still make the backup in step 2.

#### 2. Back up

Stop Nightscout so that nothing changes during the backup, then copy the database
to a file:

```sh
docker compose stop nightscout
cp docker-compose.yml docker-compose.yml.before-upgrade
docker compose exec -T mongo mongodump --db nightscout --archive --gzip > nightscout-before-upgrade.archive.gz
```

Look for a line like `done dumping nightscout.entries (12 documents)`. Your
number will be larger. If it is missing or says `0`, stop: the backup does not
hold your readings.

Then check that the file is whole:

```sh
gunzip -t nightscout-before-upgrade.archive.gz
```

No answer means that it is. If it prints an error, stop: the backup cannot be
used. Never use the same file name twice: the backup command empties an existing
file before it starts. If you make another backup, change the name, for example
to `nightscout-before-upgrade-2.archive.gz`.

Keep a copy of the file on another computer or drive. It
holds your health data, so keep it private.

#### 3. Set the FCV to 5.0, while still on MongoDB 5.0

In `docker-compose.yml`, make the image line under `mongo:` read
`image: mongo:5.0.32`. Then start the database:

```sh
docker compose up -d mongo
```

Wait half a minute, then run:

```sh
docker compose exec mongo mongo --quiet --eval 'printjson(db.adminCommand({setFeatureCompatibilityVersion: "5.0"}))'
```

It should answer `{ "ok" : 1 }`. Run step 1 again and check that it shows `5.0`.
After this change a MongoDB 4.4 server can no longer start on this data.

#### 4. Move to MongoDB 6

Change the image line to `image: mongo:6.0.27`, or put in the new
`docker-compose.yml` with your own settings copied into it. Then:

```sh
docker compose up -d mongo
```

Wait a minute, then check that `STATUS` starts with `Up`:

```sh
docker compose ps -a mongo
docker compose exec mongo mongosh --quiet --eval 'db.adminCommand({getParameter: 1, featureCompatibilityVersion: 1})'
docker compose up -d
```

Open Nightscout and check that your history is there and that new readings
arrive. Readings from the time it was stopped may or may not be filled in by
your uploader. Leave the FCV at `5.0` for now.

#### If MongoDB 6 does not start

What you see: the Nightscout page does not load, or shows no data, and
`docker compose ps -a mongo` shows `Restarting (62)`. This command prints a line
that mentions `featureCompatibilityVersion` and `4.4`:

```sh
docker compose logs mongo | grep -m 1 "UPGRADE PROBLEM"
```

**Do not delete the database folder.** Stop, then go back to MongoDB 5.0 on the
same data:

```sh
docker compose stop
```

Make the image line read `image: mongo:5.0.32`, run `docker compose up -d mongo`,
wait half a minute, then follow steps 1 to 4 above. If step 2 already gave you a
good backup, skip it. The data is kept.

#### Restoring the backup

Only if your data is missing or wrong after these steps. This **replaces** the
Nightscout database with the backup, so anything uploaded after the backup is
lost. Ask for help first if you can.

First check the file, with its own name if you changed it:

```sh
gunzip -t nightscout-before-upgrade.archive.gz
```

If it prints an error, stop: a damaged file would replace your data with only
part of it. If it prints nothing, go on, with the database running:

```sh
docker compose stop nightscout
docker compose exec -T mongo mongorestore --archive --gzip --drop < nightscout-before-upgrade.archive.gz
docker compose up -d
```

### Check persistent identifier indexes

The default `WRITE_IDENTIFIER_INDEX=try` attempts to create unique indexes for identifiers at startup. Check startup logs and admin notices for each collection, including any index still building. A collection with existing duplicates can continue without the new index. Record which indexes exist and compare the duplicate counts with the backup. Investigate conflicts separately. Review the [index and cleanup procedure](architecture/write-intent.md) before making any data changes. Setting the mode to `off` leaves an existing index enforced.

## Check uploaders and access

- **Dexcom Share** moves to the [Connect Share source](runtime-upgrade.md#legacy-dexcom-bridge-retirement). Verify the account, region or custom server. Check the first backfill and subsequent refreshes. Update filters that expect the old `share2` device name to include `nightscout-connect`.
- **MiniMed CareLink** needs `connect` in `ENABLE`, the `minimedcarelink` source and `CONNECT_COUNTRY_CODE` for the country where the account was created. Verify region, patient and pump status. Missing country or conflicting source credentials can prevent startup. Follow the [MiniMed mapping](runtime-upgrade.md#legacy-minimed-mmconnect-retirement). Connect runs one source per instance.
- **AAPS, Loop and Trio** need a live upload check after a disconnect and restart. Compare the uploader's history with stored treatments, device status, temporary targets, profile changes and the follower display. Watch for duplicate uploads after token renewal. Check request limits in the app and reverse proxy. Split oversized batches instead of repeatedly sending an unchanged rejected body.

### Check follower access and token renewal

Before upgrading, identify which followers need settings updates. On the test site, use each client's own token with `GET /api/v3/status`. Compare `result.apiPermissions` with the assigned roles. Nightscout now reports collection-specific grants without changing the roles. Verify that read-only users cannot write. Care Portal allows treatment creation. Dashboard reads, edits and deletions need separate grants.

**Settings access has changed on both new and upgraded sites.** By default, `GET /api/v3/settings/{identifier}` requires `api:settings:admin`. Look for `r` in `result.apiPermissions.settings`. For example, `cu` allows creating and updating settings but omits read access.

| Client access | Expected result for an existing settings document | What to verify |
| --- | --- | --- |
| Settings admin, including the standard AAPSClient 4.0.0 paired role | HTTP 200 | Confirm that the follower receives a settings update after reconnecting. |
| Settings read without settings admin | HTTP 404, as for a missing document | AAPSClient 4.0.0 continues syncing without refreshing settings. Check glucose, treatments and device status separately. |
| Neither permission | HTTP 403 | Check the assigned role if this client needs settings. |

**An AAPSClient given a read-only token by hand needs pairing again.** It keeps receiving glucose and treatments, but no longer the main phone's pump type, synced preferences and active scene. What it shows for those can be out of date. Its log says only `no doc yet`. Pair it again from the main phone.

**An AndroidAPS main phone needs settings admin too.** AndroidAPS uploads only when `GET /api/v3/status` shows full access (`crud`) to every collection, or while its live connection is up. A role made by hand with read, create, update and delete but without `api:settings:admin` now shows `cud` for settings, so uploads wait whenever the live connection is down, and stop if it is turned off in the app. The app's log then says `No write permission`. Before upgrading, add `api:settings:admin` to that role. The built-in `admin` role and `api:*:*` already include it.

Use the client's pairing workflow where appropriate. Grant settings admin only to clients trusted with **all** saved settings. Listing settings, reading their history and receiving live settings updates still require settings admin.

If a client needs temporary compatibility, review the [settings and follower guide](runtime-upgrade.md#api-v3-settings-and-followers) first. Setting `API3_SETTINGS_STRICT_READ_ENABLED=false` and restarting restores reads by ID for **every** client with settings read permission. Remove the override and restart after updating affected clients.

**Test renewal and reconnect.** An expired JWT still returns HTTP 401. Confirm that the client obtains a new token, retries the request and resumes syncing without duplicate uploads. Expiry alone should cause neither a failed-login notice nor an extra delay. Investigate repeated 401 responses after renewal. Check that live updates resume when the socket reconnects.

### Check live browser connections

Leave `SOCKET_ALLOWED_ORIGINS` unset if all web viewers use the same scheme,
host and port as Nightscout. If a viewer uses Socket.IO from a different
origin, add the **viewer's** origin before upgrading. For a dashboard at
`https://viewer.example.org:8443/dashboard` and a clock at `https://clock.example.org`,
use this setting.

```text
SOCKET_ALLOWED_ORIGINS=https://viewer.example.org:8443,https://clock.example.org
```

List only trusted HTTP or HTTPS origins, including any non-default port.
Paths, trailing slashes, wildcards and `null` prevent startup. Restart after
changes. This setting covers Socket.IO polling and WebSocket connections
for live data, alarms and storage. `CORS_ALLOW_ORIGIN` controls HTTP API
CORS responses separately. Native clients that omit `Origin` need no entry.
Clients still need the usual permissions.

Behind a reverse proxy, preserve `Origin` and the public host and port.
If the proxy terminates TLS or rewrites the host, check the
[forwarded headers and proxy trust settings](runtime-upgrade.md#live-browser-connections).
On each viewer, verify a new reading arrives without refreshing, then
disconnect, reconnect and verify another update.

### Check sign-ins behind a proxy

No new setting is required to keep working. With `TRUST_PROXY` unset,
repeated sign-in failures across clients behind one proxy can add up to 250 ms
to another sign-in. Check uploader retries and viewer reconnections.

That wait does not protect a site on its own. With `TRUST_PROXY` unset,
Nightscout reads client addresses from headers any caller can set, so the
per-address delay does not hold back a caller who changes them, and the short
shared wait slows only requests sent one at a time. For real protection, set
`TRUST_PROXY` for your proxy chain
([which value for which platform](proposals/trusted-proxy-migration.md#which-setting-for-which-deployment)),
confirm it with the one-request check in that guide, and limit sign-in
attempts at the ingress. A long `API_SECRET` remains the main defence against
guessing.

If your proxies connect from a private network (a Docker or home-server proxy,
most cloud load balancers), `TRUST_PROXY=private` works without counting hops.
Every host on that network is then trusted. If your platform's proxy connects
from a public address, list its addresses, or set `TRUST_PROXY_CLIENT_HEADER` to
the header it writes the client address into. Use the header only after
checking that a copy sent by a client is replaced. With `TRUST_PROXY` unset,
Nightscout logs once when `private` would resolve a different address.
The API v2 token exchange now counts a wrong access token as a failed sign-in,
with the same delays.

Older clients may still send `?secret=` or `?token=` in a URL. These requests
remain supported in v16, but the credential can appear in browser history,
copied links, and proxy or hosting logs before Nightscout sees the request.
Use the `api-secret` or `Authorization` header where the client supports it,
avoid sharing credential-bearing URLs, and suppress query strings in upstream
access and error logs. This exposure remains until those clients migrate.

### Check custom reports and queries

Review [count and slice permissions](runtime-upgrade.md#count-and-slice-storage-permissions) and [profile batch validation](runtime-upgrade.md#api-v1-profile-uploads). Replay saved searches and uploader queries against the test site. Compare the returned records with 15.0.9, including the first and last records of each day. Nightscout screens API v1 `$regex` and `/pattern/flags` filters and API v3 `$re` filters by default.

- **Check the field.** API v3 accepts `$re` on specific text fields in each collection, including queries sent through `filter_parameters`. For a custom text field, add its exact path to `API3_REGEX_EXTRA_FIELDS` (for example, `entries.vendor.model`) and restart. This grants no additional read access.
- **Check the pattern.** Use a single string of up to 512 characters. For an API v1 case-insensitive filter, replace `^(s|m)+` with `^[sm]+` and keep the `i` flag.
- **Check UTC dates.** In API v3, `created_at$re=2026-01-10` matches midnight UTC. Use `created_at$re=^2026-01-10` to match the whole UTC day.

For HTTP 400 on a regex filter, check the field and simplify the pattern before retrying. For HTTP 503 with `Query took too long`, narrow the date range or use an equality filter. See the [supported fields and regular expression limits](runtime-upgrade.md#regular-expression-filters).

### Check request limits

Inspect your reverse proxy and hosting provider's request limits as well as Nightscout's. The smallest limit on the path determines which batches can arrive. Test realistic device status and profile history batches with your usual proxy and Content Security Policy settings. Check that saved rows appear exactly once after a retry. Measure the entire JSON request, including the array wrapper. A valid number of records can still be too large in bytes.

Check the [README](../README.md) for your build. `UPLOAD_BODY_LIMIT` sets one limit for API v1 entries, treatments, device status, profile and food. All five default to 50 MiB per JSON request. A lower configured limit applies to all five, so retest every uploader after changing it. Earlier profile and food parsers capped JSON at 1 MiB. If you get HTTP 413, reduce the batch size and check each limit on the path before increasing server memory use.

API v1 status requests share `STATUS_REQUEST_LIMIT`, which defaults to 600 requests per minute per client address (IPv6 /56). Clients behind a shared address can use up the same allowance. Check that `TRUST_PROXY` matches your proxy setup. Test simultaneous dashboard reloads and monitoring checks. On HTTP 429, wait for the number of seconds in `Retry-After` before trying again.

### Check incremental history

**AAPS 4.0.0 can report success with missing treatments.** In a test with 501 changes sharing one server modification time, the client received 500. Treatments recorded hours apart can share that timestamp after a bulk import. After an import or offline sync, compare treatment counts and identifiers with the source before replaying any uploads.

For integrations using the API v3 millisecond history URL, check each response before moving the cursor.

1. If `Nightscout-History-Incomplete: true` is present, **keep the previous cursor**, even on HTTP 200. Retry from that cursor with a larger page, up to `API3_MAX_LIMIT` (1,000 by default). If the group still exceeds the limit, reconcile the collection separately before resuming.
2. Stop on an empty page. Otherwise, use the modification timestamp from the page's `ETag` for the next request. A short page can mean the server held back a group for the following page.

#### Recover missed treatments without changing AAPSClient

Nightscout raises an admin notice when the first group in a requested treatment history page exceeds a limit of 500 or more. The notice requires admin notifications to be enabled and clears on restart. A client that already advanced past the group may never trigger it. After an import, check the database even if no notice appeared.

Run the following command from the v16 application directory with the site's database and collection settings. The runtime container includes the script. It scans the numeric `srvModified` index, including invalidated records, and prints only aggregate counts and recovery status. Confirm the expected database and collection first. A scan during writes can be inconsistent.

```sh
node scripts/treatment-history.js
```

- If `pending` is true, follow the interruption procedure below, even when `affected` is zero.
- If `affected` is zero and no recovery is pending, no repair is needed for this issue. The scan cannot detect missing timestamps, hard deletions or other causes of missing data.
- If `groupsOver500` is positive, `affected` counts **all** records in those groups. Clients can have different subsets. Reissuing the whole group gives each client another chance to receive every ID.

**Plan a maintenance window.** Stop all Nightscout instances, importers and other writers. Keep clients disconnected until verification finishes. Take a verified backup and rehearse on an isolated restore. Run the scan again. Use only one recovery process. The flags confirm precautions you have taken yourself. They cannot stop writers or create a backup.

```sh
node scripts/treatment-history.js --apply --offline --backup-confirmed
```

The command changes only `srvModified` on affected treatments. It preserves event times, identifiers, amounts, creation times and deletion flags. It requires write access to treatments and a reserved collection named `nightscout_history_repairs` in the same database. A temporary recovery plan stores record IDs and sync times there until verification succeeds. Protect it like the treatment collection. The command refuses more than 50,000 affected records or a clock advance beyond the server's future timestamp tolerance. Seek maintainer help if it refuses the dataset.

**If interrupted**, keep writers stopped, check the error and rerun the read-only scan. If a plan is pending and the data has remained offline and unchanged, resume with the same configuration. If another writer ran, records changed or verification fails, retain the plan and backup for review.

```sh
node scripts/treatment-history.js --resume --offline --backup-confirmed
```

Before restarting, confirm a final scan shows `pending: false` and `affected: 0`. After restart, compare treatment IDs and counts with the source on each client, including previously synced records. Check a subsequent sync for duplicates. Other clients will also see these records as updates. Rolling back the application alone leaves the new sync times in place.

### Meal retries and corrections

API v3 distinguishes insulin-only, carb-only and combined Meal Bolus records at the same instant. Save the returned identifier for edits, particularly when adding or removing a component. A retry can retain an existing v15 identifier. The upgrade leaves existing duplicates for review and cannot reconstruct overwritten data.

**An ambiguous upload can be refused with HTTP 400.** AAPS 4.0.0 can continue with later items without retrying that item. Look for the grouped admin notice and the UTC treatment time in the server log. Compare source and stored records before correcting a specific entry. A create-only token can receive 403 on a retry because deduplication requires update permission. See [meal examples and rollback limits](runtime-upgrade.md#meal-uploads-through-api-v3).

## Verify the dashboard and reports

**To keep the v15 Classic layout, set `THEME=2014` or `THEME=classic`.** The old value `default` now selects Immersive. Check each browser because saved choices take precedence over server settings. **Reset, and use defaults** restores the site settings in that browser.

| Previous setting or desired appearance | What to use in v16 |
|---|---|
| Unset, `default`, `colors` or `modern` | Immersive, with readings coloured by range. |
| `colorblindfriendly` | Immersive with the blue-orange palette unless another palette is selected. |
| Responsive layout with mostly grey readings | `THEME=reserved`. Check both the alarm and stale-data indicators. |
| Connected glucose trace | `READINGS=line` or `READINGS=both` on Immersive or Reserved. The default is `dots`. Classic always uses dots. |

The four palettes and browser controls are described in [Display settings](modern-dashboard.md#display-settings). Changing the display does not change alarm thresholds.

### Compare the live display

- Reload an existing tab with its old cache intact and open a fresh browser. On a test site check the current value, trend arrow and units against the alarm background. Urgent rings should leave the readings visible. Check the snooze controls on a narrow screen. Routine cache clearing is unnecessary.
- On the lower chart, scroll horizontally or hold Shift while using the mouse wheel. Confirm the time window moves and return to the latest reading. Compare the clock view with the dashboard after several closely spaced uploads. Check the value, direction and age after reconnecting.
- If an Insulet status omits the reservoir amount, expect **Unknown** unless the uploader supplies a display override. A reported refill or an explicit 50+ U can still appear.
- Optional browser settings add the scheduled rate alongside a temporary basal, reported OpenAPS activity in U/min, and target, ISF, CR and sensitivity ratio from the latest OpenAPS suggestion. All start off. Values labelled **Uploader units** can differ from the dashboard units. Missing fields are omitted.
- Compare glucose, units, trend and age with the uploader in both browsers. Verify the next live update, reconnect, sound, acknowledgement and snooze expiry on the devices that receive alarms.

### Compare historical reports

- Use the profile time zone when checking yesterday and previous-week shortcuts. Filter treatment notes alongside event type. Exclude a date or days containing an event, then check that Week to Week counts only selected days in its weekly and calendar-month averages. Missing profile history or unfinished days leave basal and total insulin unavailable.
- In Day to Day, enable **Profile targets** to see the scheduled range. Temporary targets and overrides can differ from that schedule. Enable IOB or COB and hover over a reading to see the most recent Loop value at or before that time, up to 15 minutes old. A missing hover value is distinct from zero. Day to Day and Loopalyzer can show a labelled treatment estimate for a metric missing for a whole day. They preserve gaps within uploaded series.
- Check the IOB scale, prediction colours, exercise captions and temporary target units. In Profiles, switch between records to check uploaded Loop limits and presets.
- Compare the same dates and time zone in both releases. Confirm a note-only edit preserves the reading, units and full timestamp. Check meal counts across Day to Day and Daily Stats. Hourly Stats distinguishes unavailable basal data from a zero adjustment.
- Distribution percentages use processed readings, including short-gap interpolation. A long gap contributes no readings. The default 70–180 mg/dL range includes 180. A custom 70–180 range places 180 in the high band. The fixed summary keeps its standard thresholds. Distribution and Daily Stats remember Bar or Pie separately.

### Check your alarm thresholds

A mistyped glucose threshold can remove or weaken an alarm, in v16 as in earlier
releases. Examples are `BG_LOW=3.9` on a site in mg/dL, `BG_LOW=55 mg/dl` with the
unit in the value, or a `BG_LOW` above `BG_TARGET_BOTTOM`. **The thresholds in
use are the same as in v15.0.9, but v16 now tells you when one cannot be right.**
One low alarm does change: a reading of 39 mg/dL (2.2 mmol/L), which the
dashboard shows as LOW, now raises the low alarm (the urgent low alarm with the
usual thresholds). v15.0.9 skipped it.

After the first start, sign in as an admin and open the admin notices, or look in
the server log, for **Check your glucose alarm thresholds**. It names each
setting and what is wrong with it.

- Correct `BG_LOW`, `BG_TARGET_BOTTOM`, `BG_TARGET_TOP` and `BG_HIGH` and restart.
  They must be numbers from 40 to 600 mg/dL, with `BG_LOW` the lowest and `BG_HIGH`
  the highest. On a site with `DISPLAY_UNITS=mmol` you can write them in mmol/L,
  from 2.3 to 29.9. A number of 30 or more is read as mg/dL there too, so write a
  higher threshold in mg/dL: `BG_HIGH=33` means 33 mg/dL. The lowest reading is 39, shown as LOW, so a low alarm never
  sounds with a threshold of 39 mg/dL (2.2 mmol/L) or less.
- To switch an alarm off on purpose, for example where you now use `BG_LOW=0` or
  `BG_HIGH=1000`, set `ALARM_URGENT_LOW`, `ALARM_LOW`, `ALARM_HIGH` or
  `ALARM_URGENT_HIGH` to `off` and give the threshold a normal value. The notice
  then goes away.
- Only an admin can read the notice. Other viewers see the notice icon and are asked
  to sign in. With `ADMIN_NOTIFIES_ENABLED=off` it is only in the log.

### Check alarm snoozes

**Reload every dashboard after upgrading.** A high snooze leaves low alarms
enabled and vice versa. Within the same alarm group, an urgent snooze also
covers warnings in that direction. A warning snooze allows escalation to
urgent. Automatic treatment snoozes still apply to the whole group.

Compare each device's snooze choices with the server's [alarm settings](../README.md#alarms).
The server accepts up to the longest entry in the active alarm's
`ALARM_*_MINS` list. For example, the default `ALARM_URGENT_LOW_MINS` is
`15 30 45`, so the server declines a 60-minute urgent low snooze. A page
can still silence its own alarm while other devices continue to sound.
Check for a warning and confirm the result on a second device.

**For integrations**, acknowledgement requires `notifications:*:ack` and
the active alarm's level and group. Send the duration (`time` over HTTP)
as a positive whole number of milliseconds. Omitting it selects 30 minutes
or the configured maximum, whichever is shorter.

For glucose alarms, echo the received `eventName` (`high` or `low`) in the
query to `GET /api/v1/notifications/ack` or as the fourth argument of the
[Socket.IO ack event](../lib/api3/doc/alarmsockets.md#acking-alarms-and-announcements).
The server rejects a direction mismatch. Older clients that omit it still
acknowledge the current alarm at that level in that group. A delayed high
acknowledgement can therefore silence a new low at the same level.

If the server rejects the duration or direction, HTTP returns 400.
Socket.IO reports `success: false` to the callback or sends `ack_error` to
the sender. Check the current alarm before trying again.

### Test a disconnect and an alarm acknowledgement

Use an isolated test site with synthetic data and notification delivery disabled for real recipients.

1. Check the source shown for insulin on board (IOB) and carbs on board (COB). Simulate a gap in device status while glucose updates continue. A Care Portal estimate can differ from a device reading. Check that an unavailable value is distinguishable from zero, then resume uploads and confirm the new device values appear.
2. In Classic and Modern, snooze a test high and confirm a low still sounds. Repeat in reverse. Snooze a warning and verify that an urgent alarm in the same direction still sounds.
3. Check the full snooze period, reconnect and expiry on each receiving device. If the condition persists, the alarm should sound again after expiry.
4. Connect two viewers to the same site. Acknowledge a test alarm from one viewer and check that the other receives the clear. Restart the test server and reconnect both viewers. The server keeps snoozes in memory, so an active condition can trigger another alarm after restart.

## If you need to roll back

For a single site on MongoDB, rolling back the application normally leaves the database in place. A database restore is a separate recovery step.

Pause writes and capture the current database state first. If your host uses `/api/health`, restore the previous probe before switching back to v15. Record which uploads arrived after the backup. Restore the previous app image, runtime and app configuration while **keeping the current database server and volume**. Do not run an old Compose file wholesale after a database upgrade. Restore the original theme settings and reload each viewer. Check connection, indexes, authenticated reads, retries, new writes and alert delivery. The earlier app can still encounter the original meal overwrite behaviour.

Three effects of going back to 15.0.9:

- **`TRUST_PROXY=private` stops 15.0.9 from starting.** Put back the value you used before, a hop count or an address list, before you start the old version.
- **AndroidAPS insulin and carbs can be counted twice.** If AndroidAPS sends a bolus (other than an SMB) or carbs of 12 g or more again around the switch, for example because it never saw the reply, 15.0.9 can store a second copy. Insulin on board (IOB) and carbs on board (COB) in Nightscout then read too high. Let uploads finish before you switch. Afterwards compare the last day's boluses and carbs with the pump or AndroidAPS before relying on IOB or COB in Nightscout, and delete any second copy.
- **The identifier indexes stay in the database, and that is normally fine.** They also stop some duplicates. Remove them only if the 15.0.9 log names `identifier_unique`: an upload is then being refused, and new readings from that uploader can stop arriving. To remove them, start v16 once with `WRITE_IDENTIFIER_INDEX=drop`, check the log, then return to 15.0.9.

If database recovery is needed, restore the verified backup to a separate location, compare it with the current data and account for every later write before switching over. Avoid automated index removal, blind replay or overwriting the only copy.
