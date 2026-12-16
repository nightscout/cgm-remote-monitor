# Upgrading Nightscout from 15.0.9 to 16.0.0

Choose your application version and database version separately. **The v16 Compose example changes MongoDB from 5.0.32 to 6.0.27 on the same data directory.** An existing site can update Nightscout while keeping its current database server.

## Before you deploy

1. Record the running app version, image digest or Git commit, Node version, configuration, MongoDB version, feature compatibility version (FCV), topology and data directory. Keep credentials in your secret store. Keep the old application image available.
2. Make a consistent backup using your database provider's procedure. Restore it to a separate test database. Compare readings, treatments, profiles, counts and indexes. For a standalone server, stop writers for a consistent dump. See the [MongoDB backup and restore guide](https://www.mongodb.com/docs/manual/tutorial/backup-and-restore-tools/).
3. Rehearse on that copy with outbound notifications and live importers isolated. Verify both upgrade and rollback before scheduling the cutover. Avoid two importers writing to the same site.
4. Check each uploader below. A dashboard that loads can still be showing old readings.

### Check the runtime

For source and hosted installs, verify the Node version at build time and in the running app. Nightscout requires at least 22.24.0 within Node 22, 24.24.0 within Node 24, or 26.15.0 on the Node 26 line. Use a supported patched release. Node 20 can no longer start Nightscout. The Docker build and `.nvmrc` select 24.24.0.

For source installs, select the runtime before running `npm ci`. Confirm the production build completes and starts after pruning. On Azure App Service for Windows, check the [Node version setting](https://learn.microsoft.com/en-us/azure/app-service/configure-language-nodejs) and confirm both `node --version` in Kudu and `process.version` in the application meet the minimum. A setting of `~24` alone cannot confirm the patch version. Check the actual runtime after a restart on every hosting platform.

## Choose a database path

| Starting point | Deployment steps |
| --- | --- |
| Existing Compose database, app-only upgrade | Keep the current `mongo.image` and volume mapping. Set `nightscout.image` to the desired published version or digest. Check the rendered service images with `docker compose config --images`. With MongoDB already running, run `docker compose pull nightscout` then `docker compose up -d --no-deps nightscout`. Verify the database image and mount stayed the same. |
| Existing MongoDB 5.0 standalone, upgrading the database too | Check the [MongoDB 5 to 6 prerequisites](https://github.com/mongodb/docs/blob/v6.0/source/release-notes/6.0-upgrade-standalone.txt), including FCV 5.0. Stop application writes, shut down the server cleanly and follow the standalone procedure. Select `mongo:6.0.27` in Compose, retaining the exact data mount. Verify logs, data and FCV before restarting Nightscout. Treat raising FCV as a separate decision after validation. |
| Existing MongoDB 6, 7 or 8, or externally managed database | Keep the operator's database version and connection settings for the app upgrade. Use your topology's procedure for a separate server upgrade. Never point the example's older binary at a newer data directory. |
| Existing 4.4 installation | Single-site compatibility is best effort outside the supported test matrix. Follow the vendor's successive major upgrades, first 4.4 to 5.0, then 5.0 to 6.0, then 6.0 to 7.0 and 7.0 to 8.0 as needed. Check the prerequisites and FCV at every step. |
| New deployment | Use an empty data directory and a supported MongoDB release. The example uses 6.0.27. MongoDB 5 and 6 are past upstream support. Choose a release still supported by its vendor within the Nightscout support matrix. Replace example secrets and hostnames before starting. |

The operator chooses the database image directly in Compose. No new Nightscout setting is required. Preserve the existing Compose project and the resolved host path for `/data/db`, including any `NS_MONGO_DATA_DIR` override. Moving the Compose file can change the meaning of a relative path. If an existing database looks empty, stop writes and check the mount first.

See [database support and version-specific steps](runtime-upgrade.md#mongodb-support-during-modernization) for supported patch levels, Atlas authentication and upgrade references.

### Check persistent identifier indexes

The default `WRITE_IDENTIFIER_INDEX=try` attempts to create unique indexes for identifiers at startup. Check startup logs and admin notices for each collection, including any index still building. A collection with existing duplicates can continue without the new index. Record which indexes exist and compare the duplicate counts with the backup. Investigate conflicts separately. Review the [index and cleanup procedure](architecture/write-intent.md) before making any data changes. Setting the mode to `off` leaves an existing index enforced.

## Check uploaders and access

- **Dexcom Share** moves to the [Connect Share source](runtime-upgrade.md#legacy-dexcom-bridge-retirement). Verify the account, region or custom server. Check the first backfill and subsequent refreshes. Update filters that expect the old `share2` device name to include `nightscout-connect`.
- **MiniMed CareLink** needs `connect` in `ENABLE`, the `minimedcarelink` source and `CONNECT_COUNTRY_CODE` for the country where the account was created. Verify region, patient and pump status. Missing country or conflicting source credentials can prevent startup. Follow the [MiniMed mapping](runtime-upgrade.md#legacy-minimed-mmconnect-retirement). Connect runs one source per instance.
- **AAPS, Loop and Trio** need a live upload check after a disconnect and restart. Compare the uploader's history with stored treatments, device status, temporary targets, profile changes and the follower display. Watch for duplicate uploads after token renewal. Check request limits in the app and reverse proxy. Split oversized batches instead of repeatedly sending an unchanged rejected body.
- **API v3 token renewal** can start with HTTP 401 when the current JWT expires. Confirm that the client obtains a fresh token and resumes uploading. Expiry alone should no longer trigger a “Failed authentication” admin notice. Investigate repeated 401 responses after renewal.
- **Permissions** remain scoped. With a restricted token, compare `result.apiPermissions` in `GET /api/v3/status` with the assigned roles. A Care Portal role can create treatments. Dashboard reading, updating and deleting are separate grants. Confirm that read-only subjects cannot write. Check [count and slice permissions](runtime-upgrade.md#count-and-slice-storage-permissions) and [profile batch validation](runtime-upgrade.md#api-v1-profile-uploads) before moving integrations.

### Check request limits

Inspect your reverse proxy and hosting provider's request limits as well as Nightscout's. The smallest limit on the path determines which batches can arrive. Test realistic device status and profile history batches with your usual proxy and Content Security Policy settings. Check that saved rows appear exactly once after a retry. Measure the entire JSON request, including the array wrapper. A valid number of records can still be too large in bytes.

Check the [README](../README.md) for your build. `UPLOAD_BODY_LIMIT` sets one limit for API v1 entries, treatments, device status, profile and food. All five default to 50 MiB per JSON request. A lower configured limit applies to all five, so retest every uploader after changing it. Earlier profile and food parsers capped JSON at 1 MiB. If you get HTTP 413, reduce the batch size and check each limit on the path before increasing server memory use.

API v1 status requests share `STATUS_REQUEST_LIMIT`, which defaults to 600 requests per minute per client address (IPv6 /56) on each Nightscout process. Clients behind a shared address can use up the same allowance. Check that `TRUST_PROXY` matches your proxy setup. Test simultaneous dashboard reloads and monitoring checks. On HTTP 429, wait for the number of seconds in `Retry-After` before trying again.

### Check incremental history

After a large import or a long offline period, compare treatment counts and identifiers with the source. Several records can share one server modification time even when the treatments occurred hours apart.

For API v3 clients using the millisecond history URL, continue from each page's `ETag` until you receive an empty page. A short page can mean the server held back a group for the next page. If `Nightscout-History-Incomplete: true` is present, keep the previous cursor and retry with a larger page up to the server maximum. If that still cuts through a group, reconcile that collection separately before resuming.

AAPS 4.0.0 can report success after receiving only 500 of 501 treatment changes with the same server modification time. Check both histories before replaying anything. A successful sync alone cannot rule out a missing record in this case.

### Meal retries and corrections

API v3 distinguishes insulin-only, carb-only and combined Meal Bolus records at the same instant. Save the returned identifier for edits, particularly when adding or removing a component. A retry can retain an existing v15 identifier. The upgrade leaves existing duplicates for review and cannot reconstruct overwritten data.

**An ambiguous upload can be refused with HTTP 400.** AAPS 4.0.0 can continue with later items without retrying that item. Look for the grouped admin notice and the UTC treatment time in the server log. Compare source and stored records before correcting a specific entry. A create-only token can receive 403 on a retry because deduplication requires update permission. See [meal examples and rollback limits](runtime-upgrade.md#meal-uploads-through-api-v3).

## Verify the dashboard and reports

- Modern is the default when no preference is set. Stored browser choices take precedence, including Classic and colour-blind themes. `THEME=default` selects Classic on the server. Use **Reset, and use defaults** to return a browser to the site's settings. See [dashboard preferences](modern-dashboard.md).
- Check a fresh browser and one with saved preferences. Confirm current glucose, units, trend and age against the uploader. Verify the next live update, reconnect, sound, acknowledgement and snooze expiry on the devices that receive alarms.
- Compare the same dates and time zone in both releases. Confirm a note-only edit preserves the reading, units and full timestamp. Check meal counts across Day to Day and Daily Stats. Hourly Stats distinguishes unavailable basal data from a zero adjustment.
- Distribution percentages use processed readings, including short-gap interpolation. A long gap contributes no readings. The default 70–180 mg/dL range includes 180. A custom 70–180 range places 180 in the high band. The fixed summary keeps its standard thresholds. Distribution and Daily Stats remember Bar or Pie separately.

### Test a disconnect and an alarm acknowledgement

Use an isolated test site with synthetic data and notification delivery disabled for real recipients.

1. Check the source shown for insulin on board (IOB) and carbs on board (COB). Simulate a gap in device status while glucose updates continue. A Care Portal estimate can differ from a device reading. Check that an unavailable value is distinguishable from zero, then resume uploads and confirm the new device values appear.
2. Trigger a test alarm, acknowledge it and check the whole snooze period, expiry and reconnect on each receiving device. Verify that an escalation still reaches the intended recipients.
3. If the site uses multiple server processes, repeat the check with clients on different processes. In the standard single-server setup, snoozes are held in process memory. A shared MongoDB database alone does not synchronise them. A restart or reconnect to a different process can bring the alarm back early. Verify the deployment's behaviour before switching users over.

## If you need to roll back

Pause writes and capture the current database state first. Record which uploads arrived after the backup. Restore the previous app image, runtime and app configuration while **keeping the current database server and volume**. Do not run an old Compose file wholesale after a database upgrade. Check connection, indexes, authenticated reads, retries, new writes and alert delivery. The earlier app can still encounter the original meal overwrite behaviour.

Database recovery is a separate operation. If needed, restore the verified backup to a separate location, compare it with the current data and account for every later write before switching over. Avoid automated index removal, blind replay or overwriting the only copy.
