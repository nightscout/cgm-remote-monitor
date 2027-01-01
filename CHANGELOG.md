# Changelog

All notable changes to cgm-remote-monitor are documented in this file.

## [Unreleased]

### Beta features

These are included for preview and feedback. Both are off unless you turn them
on, and both may change in a later release. See
[beta features](docs/upgrade-to-v16.md#beta-features) in the upgrade guide.

- **Sign-in through an identity provider (OIDC), beta.** Add `oidc` to `ENABLE`
  and follow the [OIDC sign-in guide](docs/oidc-sign-in.md). The API secret and
  tokens keep working. The site does not start if a role in
  `OIDC_FALLBACK_ROLES` allows more than reading.
- **Multitenant roles, beta.** `nightscout multitenant <role>` serves many sites
  from one PostgreSQL deployment. Not yet recommended for sites people rely on
  for alarms. The commands `admin`, `migrate`, `load`, `compare` and
  `legacy-catchup` serve these deployments. See the
  [README](README.md#multitenant-roles-nightscout-multitenant-beta).

### Added

- **Dashboard navigation** supports horizontal scrolling and Shift+wheel over the lower chart to move the visible time window. Vertical scrolling still moves the page.
- **Display settings** let you choose a theme, one of four palettes and how readings are drawn. Immersive and Reserved support dots, a line or both. The original 2014 layout uses dots.
- **`TRUST_PROXY=private`** trusts proxies on loopback, private, link-local and
  carrier-grade NAT addresses, without counting hops. A caller on the public
  internet cannot choose its address; every host on those networks can.
  **`TRUST_PROXY_CLIENT_HEADER`** names one header your platform sets to the
  client address (for example `do-connecting-ip` or `Fly-Client-IP`). Nightscout
  reads it only from a trusted proxy, and setting it with `TRUST_PROXY` unset
  means `private`. Both are opt-in; unset behaves as before, and logs once when
  `private` would resolve a different address. See the
  [proxy guide](docs/proposals/trusted-proxy-migration.md#which-setting-for-which-deployment).
- **Hosted readiness** checks can use [GET /api/health](docs/upgrade-to-v16.md#check-hosted-readiness) without a token. The response contains only a status. It checks startup and database access.
- **Dashboard settings** can show scheduled basal alongside a temporary rate, reported OpenAPS insulin activity, and fields from the latest OpenAPS suggestion. These options default to off.
- **Day to Day** now labels exercise and temporary targets, matches the prediction key to the chart and shows a right-hand IOB scale. Day to Day and Loopalyzer check for uploaded IOB and COB separately each day and identify treatment estimates.
- **Reports** can exclude days by event type or date. Treatments can filter individual notes, and Profiles shows uploaded Loop limits and override presets.
- **Week to Week** shows weekly insulin and nutrition cards. Expand the comparison table for totals and daily averages by week and calendar month, using only selected days.
- **Report date shortcuts** use the profile timezone. Select yesterday, two days ago or either of the last two complete weeks.
- **Day to Day** can overlay scheduled profile targets. Hover over a glucose reading to see the scheduled range and timestamped Loop IOB and COB when available. Reference lines have more contrast and logarithmic axis labels preserve fractional mmol/L thresholds.

- **AAPSClient treatment history** now has an admin warning and a read-only
  check for groups larger than 500 records. Operators can
  [reissue affected treatments offline](docs/upgrade-to-v16.md#recover-missed-treatments-without-changing-aapsclient)
  without changing treatment dates or upgrading AAPSClient.

- **Report chart styles:** Choose Bar or Pie on Distribution and Daily Stats.
  Each report remembers its own choice in the browser and switches immediately
  using the loaded report data. Printed reports use the selected chart style.

### Changed

- **Sign-in delays behind a proxy.** With `TRUST_PROXY` unset, Nightscout
  cannot verify client addresses. After repeated failures from different
  clients through one proxy, other sign-ins through it wait up to 250 ms. This
  slows guessing one request at a time but not concurrent requests, and it is
  not a per-client limit. Set `TRUST_PROXY` for your proxy chain (`private`
  behind proxies on a private network;
  [which value](docs/proposals/trusted-proxy-migration.md#which-setting-for-which-deployment))
  and limit sign-in attempts at the ingress. Existing proxy settings continue
  to work. See the [upgrade check](docs/upgrade-to-v16.md#check-sign-ins-behind-a-proxy).
- **Installed packages.** Every install now includes the libraries the beta
  features use: `pg`, `pg-copy-streams`, `@prometheus-io/client`,
  `openid-client`, `jose` and `csv-parse`. An ordinary site does not use
  PostgreSQL.
- **Clock views** use the newest reading in a group for the value, direction and age. Late polls cannot replace newer results.
- **Pump** shows Unknown when an Insulet status omits the reservoir amount. Explicit uploader messages such as 50+ U and numeric refills still display.

- **Upgrading from v15:** Follow the [v16 upgrade checklist](docs/upgrade-to-v16.md).
  The Compose example moves MongoDB from 5.0.32 to 6.0.27 on the same mount.
  An app-only upgrade can keep the operator's database image unchanged.
  If your database was first set up with MongoDB 4.4, MongoDB 6 will not start
  until you prepare it, even if you run 5.0.32 now:
  [check before moving to MongoDB 6](docs/upgrade-to-v16.md#compose-database-check-before-moving-to-mongodb-6).
  Identifier indexes created at startup persist after an app rollback.
- **Slow Pushover answers:** Nightscout waits up to 30 seconds for Pushover to
  answer. The answer is what lets an acknowledgement on your phone snooze the
  alarm. If no answer arrives in that time, the alarm may keep sounding in
  Nightscout after you acknowledge it on the phone, and may be sent again.
- **Uploader migration:** Dexcom Share and MiniMed CareLink use Connect.
  Verify the selected source, credentials and region. CareLink requires
  `CONNECT_COUNTRY_CODE` and the Connect plugin.
- **Node.js runtime:** Upgrade to Node 22.24.0+, 24.24.0+ or 26.15.0+
  on the respective supported lines before installing v16. Docker and nvm
  now use Node 24.24.0. See the [runtime upgrade guide](docs/runtime-upgrade.md).
- **Theme migration** maps `default`, `modern`, `colors` and an unset theme to Immersive. To keep Classic, select `2014` or `classic`. The default reading style is dots. See the [display upgrade checklist](docs/upgrade-to-v16.md#verify-the-dashboard-and-reports).
- **Server log prefixes** respect terminal colour support, `NO_COLOR`, `NODE_DISABLE_COLORS` and explicit `FORCE_COLOR` settings. Redirected logs normally contain plain prefixes.
- **API v1 upload limits** default to 50 MiB per JSON request for entries,
  treatments, device status, profiles or food. Review
  `UPLOAD_BODY_LIMIT` and any smaller proxy limit. Status requests now share
  a per-address budget on each server process. See the
  [request limit checklist](docs/upgrade-to-v16.md#check-request-limits).
- **API v3 settings** now require `api:settings:admin` by default to read
  a document by ID. A read-only follower can keep receiving glucose data
  while missing settings updates. [Check follower access](docs/upgrade-to-v16.md#check-follower-access-and-token-renewal)
  before upgrading.
- **Query filters** are screened by default for API v1 and v3 regular
  expressions. API v3 limits `$re` to supported fields in each collection.
  [Check custom reports and queries](docs/upgrade-to-v16.md#check-custom-reports-and-queries)
  for affected fields, patterns and UTC date searches.
- **Live connections** require clients to renew expired tokens. Nightscout
  rechecks permissions on socket actions and disconnects clients whose
  credentials expire or are revoked. Verify that followers reconnect.
- **External browser viewers** using Socket.IO need their exact origin in
  `SOCKET_ALLOWED_ORIGINS`. The dashboard on the Nightscout origin works by
  default. HTTP API CORS settings are separate.
  [Check viewers and reverse proxies](docs/upgrade-to-v16.md#check-live-browser-connections).
- **Alarm acknowledgements** now use the active alarm's longest configured
  snooze as the server limit. A page can stay quiet while other devices
  sound if the server declines the request.
  [Check snooze limits and older clients](docs/upgrade-to-v16.md#check-alarm-snoozes).

### Fixed

- **Glucose alarms** stay active when the readings stop or the sensor sends an
  error code. The server cleared them after 10 minutes without a reading, or at
  once for an error code, as if glucose were back in range. A current reading in
  range, a snooze or a logged treatment ends them.
- **Treatment and activity timestamps** from older xDrip+ versions can contain
  the digits of the phone's language, such as Persian, Arabic-Indic, Bengali,
  Devanagari or Burmese. API v1 accepts those digits in `created_at` and still
  requires an explicit UTC offset. A response that used this
  compatibility setting includes `Deprecation: true`. Set
  `V1_LOCALIZED_TIMESTAMP_DIGITS=false` to require ASCII digits.
- **Glucose uploads from DiaBLE:** An entry's `date` and `dateString` may
  differ by up to one second. DiaBLE rounds the two differently, so some
  readings differ by exactly that. A larger difference is refused.
- **Refused treatments:** When API v1 refuses a treatment, the `Warning` header
  gives the number refused and no longer blames `WRITE_VALIDATION`. The reason is
  in the `refused` member of each treatment, or in the reply's message when all
  of them are refused.
- **Admin Tools deletion texts** in Bulgarian, Chinese (Simplified), Dutch,
  French, Hebrew, Italian, Portuguese (Brazil) and Spanish now name the data
  the task deletes. Several named another collection, so a confirmation could
  delete treatments while asking about device status or glucose entries.
- **Glucose uploads** return the correct record ID when a later reading in
  the same batch moves the timestamp. The `acknowledge` and `refuse` modes
  of `WRITE_RESEND` also apply to duplicates within a batch.
- **Low alarms** now sound for a reading of 39, which the dashboard shows as
  LOW. Simple and predictive alarms skipped it, and a low alarm that was
  already active ended with "All Clear".
  A treatment entered beside such a reading also takes its place on the graph
  from it, not only from the higher readings around it.
- **Reports** retry a full page of 1,000 treatments. If a day contains more
  than 10,000 treatments or the request fails, the report identifies the day
  and withholds partial results. Day to Day and Week to Week calculate the
  extended part of a combo bolus from its hourly rate and elapsed time.
- **Cached dashboard assets** use a build-specific stylesheet URL. Urgent rings no longer obscure readings and the glucose value, arrow and units remain legible during an alarm. Snooze controls remain clickable on responsive layouts.
- **URL handling** avoids the Node.js `DEP0169` warning when negotiating API formats, importing settings and sending webhooks.
- **Dashboard live updates** keep working behind proxies that replace the
  public hostname, including proxies that send no X-Forwarded-Host. On
  HTTPS, Nightscout accepts what the browser reports as a request to its
  own site. No setting is needed.
- **Glucose alarms** keep separate high and low snoozes. An urgent snooze
  also covers warnings in the same direction. A warning still allows
  escalation to urgent. Reload dashboards after upgrading so they send
  the alarm direction with each glucose acknowledgement.
- **Pump alerts** for suspension and stale pump data now reach the
  notification queue even when the uploader omits both battery and
  reservoir readings. Existing alert settings and priorities still apply.
- **API v3 permissions** in `GET /api/v3/status` now show collection-specific
  grants in `result.apiPermissions`. The settings read flag reflects whether
  the client can read a document by ID.
- **API v3 token renewal** still starts with HTTP 401 when a client presents
  an expired JWT. Expiry alone no longer triggers a failed-login notice
  or adds a delay to the next request. Invalid credentials still count
  as failed attempts.
- **Treatment edits** in Classic and Modern preserve the original glucose
  reading, units and full timestamp when only notes change. Check historical
  records with missing unit labels against the original source.
- The **dashboard** shows current readings before a profile exists, displays
  a reported zero for insulin or carbs on board and clears expired device
  values. Modern shows the glucose unit once while waiting for a second
  reading.
- The **Distribution report** calculates Below, In Range and Above totals
  from counts before rounding. See the
  [range boundary examples](docs/upgrade-to-v16.md#verify-the-dashboard-and-reports).
- **Failed treatment writes** no longer appear as saved on connected
  pages. Distinct treatments with a date but no separate timestamp can
  now send distinct notifications.
- **API v3 history** keeps changes with the same modification time together
  when they fit on a page. AAPS 4.0.0 can still miss changes when a group
  exceeds its page size. [Check incremental history](docs/upgrade-to-v16.md#check-incremental-history)
  after a large import or offline sync.
- **Meal Bolus uploads:** Keep insulin-only, carb-only and combined records
  distinct at the same time. Preserve existing IDs on matching retries.
  Check refused ambiguous uploads against the uploader history.
- **Dependency security updates:** Update the MongoDB driver, Engine.IO,
  Socket.IO adapter, ws, node-forge, follow-redirects and qs. Refresh Swagger UI,
  the build tools, semver and DOMPurify. Update Axios to 1.23.0, sanitize-html
  to 2.19.0 and domutils to 4.1.2; `npm audit --omit=dev` then reports no
  advisories. In stored text, a `<![CDATA[` section is now read up to its first
  `>`, and text after more than 1000 unclosed HTML elements is discarded.
- **Hourly basal adjustments:** Calculate the section formerly called netIOB
  directly from loaded profiles and temporary basals. Opening Hourly Stats
  first or hiding the basal chart no longer produces blank or zero totals.
  Explain reduced, additional and net basal units, show unavailable data
  separately from zero adjustments, and account for local hour boundaries.
  Show unavailable Day to Day insulin averages when profile history is missing.
  Isolate historical calculations from shared profiles and treatments so note-only
  edits retain profile-switch names and repeated reports keep the same timezone.
  Use the isolated historical model for Loopalyzer rates and insulin calculations too.
- **Calibrations report:** Match raw sensor signals consistently with either
  date order, excluding derived readings and missing or stale signals. Explain
  automatic chart selection, label meter values and missing raw data, and use
  colour swatches with a responsive table and chart layout.
- **Clearing a number:** An update that sends `null` for a number field, such as a
  food's fat or a treatment's carbs, removes it, as it does for text. This applies
  to API v3 `PATCH` and `dbUpdate` on the live connection. An empty text or `false`
  leaves the stored number as it is. A `null` for `date`, `mills` or `utcOffset` is
  ignored, and `PATCH` stores a cleared `duration` as 0.
- **Decimal commas:** `7,5` and `7.5` are now both read as 7.5 wherever a dose,
  carbs, glucose, a target or a profile value is typed: the Careportal, the Loop
  remote forms, the Bolus Wizard, the profile editor, the treatment editor and
  target range in reports, and the food editor. Before, some browsers turned
  `7,5` into 75, and the profile editor saved a basal rate of `0,85` as 0. Text
  that is not clearly one number, such as `1,000`, `1.000` or `5 x`, is refused:
  the message names the field, and nothing is saved. The Careportal and Bolus
  Wizard confirmation shows the number as it was understood; check it before
  you confirm. In the food editor the portion keeps decimals. Carbs, fat, protein
  and energy are still cut to whole numbers, as before (7,5 g is saved as 7 g),
  because AndroidAPS 3.4 cannot load a food list with decimals there.
  A Careportal duration of `1,5 hours` is 1.5 hours; it was read as 15. A duration
  or percent that is not clear, such as `1h 30` or `1,440 min`, is refused in the
  same way: type `1440 min`. In the treatment editor in reports, the duration and
  percent are read this way too; the duration there is in minutes (`1440`). A food's
  energy such as `1,500` is refused: type `1500`.
  Treatments an earlier version saved with a wrong amount are not corrected, and
  reports still count them.
- **Whole grams and minutes:** The Careportal and the treatment editor in reports
  now round protein and fat to whole grams and a duration to whole minutes (at
  least 1), because AndroidAPS 3.4 cannot load a treatment list with decimals
  there. The Careportal confirmation shows the rounded number. Insulin, carbs,
  glucose, targets, basal rates and percent keep their decimals. Stored values you
  do not edit, and values other apps send, are not changed.
- **Loop remote commands:** Each command is sent to the phone once. After a
  passing error at Apple it could be sent up to three times more. A failed command
  now says whether Apple refused it, it was not sent, or it may still have reached
  Loop. In the last case, check Loop before you send it again.
- **Hourly Stats:** The average of each hour keeps its decimal on mmol/L sites.
  Before, 3.9 was shown as 3.
- **Mistyped `WRITE_*` settings:** The server log now names the setting and the
  values it takes when the server starts. The site answers every page and upload
  with an error until the setting is corrected. An unknown `WRITE_VALIDATION`
  still runs as `off`, and the log says so.
- **Mistyped on/off settings:** `INSECURE_USE_HTTP`, `SECURE_CSP`,
  `UUID_HANDLING` and other settings that take only `on`, `off`, `true` or
  `false` were ignored silently when set to anything else, such as `yes` or `1`.
  They are still ignored, and the server log now names them, without the value.
- **Glucose alarm thresholds that cannot be right:** When the server starts, one
  admin notice and one log line name each of `BG_LOW`, `BG_TARGET_BOTTOM`,
  `BG_TARGET_TOP` and `BG_HIGH` that is not a number, is outside 40 to 600 mg/dL
  (2.3 to 29.9 when written in mmol/L) or is out of order. The thresholds in
  use are unchanged. See
  [check your alarm thresholds](docs/upgrade-to-v16.md#check-your-alarm-thresholds).
- **Docker image:** It now contains `tools/identifier-duplicates.js`, which the
  log and README name when stored records share an identifier. Run it with
  `docker exec <container> node tools/identifier-duplicates.js report`.
- **Refused live updates:** Over the live connection, a refused `dbUpdate`,
  `dbUpdateUnset` or `dbRemove` is answered with one object,
  `{ result: 'Refused', refused: { status, message, rules } }`. It was a list,
  which AndroidAPS 3.4 cannot read. `dbAdd` still answers with a list, one
  object per item.
- **Day to Day OpenAPS markers:** Keep the connected glucose line's hover
  targets invisible when OpenAPS is selected. They previously appeared as
  overlapping black rings that disappeared as the pointer moved over them.
  Reading highlights and OpenAPS tooltips remain available on hover.

### Testing and builds

- The test runner supports per-file database isolation, filtered runs and reusable site fixtures. Shuffled runs isolate connection settings, clean up batch data and start historical fixtures when their scenario runs. The initial database safety check remains in place.
- CI pulls MongoDB service images from the public ECR mirror and retries transient rehearsal pulls. Release tags promote the matching tested development image.

## [15.0.9] - 2026-10-21

Release notes: https://github.com/nightscout/cgm-remote-monitor/releases/tag/v15.0.9

### Fixed

- **Loopalyzer BG line:** Draw the BG line through CGM readings that are on or
  close to a 5-minute mark. A reading exactly on the mark was dropped, and one
  that arrived just after the mark left a gap in the line before it, so a day
  with readings timed like this showed a broken or missing BG line in
  Loopalyzer while Day to Day showed every reading. Readings away from the
  marks are drawn as before, and a reading that is really missing still shows
  as a gap. Fixes #6236.
- **Snooze without the API secret:** Keep an alarm quiet for the snooze chosen
  on a page that has not entered the API secret. With the default `readable`
  role such a page may not acknowledge alarms, so the server ignored its snooze
  and the alarm sounded again at the next heartbeat, within a minute. A page
  that is signed in behaves as before. Relates to #8194.
- **Server stopped by a token for a deleted subject:** Refuse a bearer token
  whose subject was deleted, or lost when the database was dropped, the same way
  as a wrong token. The token still verifies until it expires, and the first
  request that carried it, through API v1 or the websocket and alarm socket,
  stopped the server with `Cannot read properties of null (reading 'shiros')`.
  API v3 now answers such a token with 401, as it does a wrong one, instead of
  403. Fixes #8225.
- **Food Editor on phones:** Scroll the food list, or the page, when a swipe
  starts on a food or a quick pick. On a phone the list has room for two or
  three foods, and swiping on them did nothing, so the rest of the list could
  not be reached. Dragging a food into a quick pick and reordering quick picks
  still use the mouse, as before. Fixes #8192.
- **Day to Day events past midnight:** Draw an Exercise, Note, OpenAPS Offline,
  Temporary Override or other event with a duration on every day it covers. An
  exercise entered at 22:00 for four hours now shows from 22:00 to midnight on
  its first day and from midnight to 02:00 on the next, also when the next day is
  shown alone. Each part stays inside its own chart, with its label centered on
  that part. Events that start and end on the same day are drawn as before.
  Fixes #8223.
- **Credential settings converted to numbers:** Keep credential and identifier
  settings as text instead of converting any value that looks numeric. A Dexcom
  account name that is a phone number keeps its leading plus and a password
  keeps its leading zeros, so `CONNECT_SHARE_ACCOUNT_NAME=+15551234567` and
  `CONNECT_SHARE_PASSWORD=007700` reach Dexcom Share as typed rather than as
  `15551234567` and `7700`. The Medtronic CareLink and Glooko credentials, the
  legacy `BRIDGE_*` settings and `LOOP_DEVELOPER_TEAM_ID` are covered as well.
  Number and `on`/`off` conversion is unchanged for every other setting, and no
  configuration changes are required. Relates to #8056 and #8181.
- **Log volume:** Disable routine heartbeat, data-reload and Nightscout Connect
  diagnostics by default. Add `DEBUG_LOGGING=true` for server troubleshooting
  and `CONNECT_DEBUG=true` for connector-only diagnostics. Keep warnings and
  failures visible, and replace connector payload dumps with concise summaries.
  Fixes #8714.
- **MongoDB proxy dependency:** Update ip-address to 10.7.0. Add regression
  coverage for IPv4/IPv6 conversion, malformed addresses and SOCKS5 connections
  through MongoDB's installed proxy client. No MongoDB configuration or UI
  changes are required.
- **Build dependency security:** Update fast-uri to 3.1.7, the latest release
  supported by the installed Ajv 8 consumers. Add CI coverage for malformed
  authorities, safe serialization and schema-reference resolution. Keep 3.x
  compatibility; fast-uri 4 changes Unicode encoding and removes deprecated
  types. No Nightscout configuration or UI changes are required.
- **Socket.IO parser:** Update the server and Node client parser to 4.2.7.
  Honor `toJSON()` when encoding binary packets and reject malformed binary
  packets with zero attachments. Add CI coverage for live updates, binary
  acknowledgements and reconnects over polling and WebSocket, including the
  browser client served to Nightscout pages. No configuration changes required.
- **Sanitizer test reference:** Update the development-only DOMPurify dependency
  to 3.4.14. Add regression coverage for nested template sanitization, note text
  and SVG presentation attributes. Production sanitization still uses
  `sanitize-html`; stored data and UI behavior are unchanged.
- **YAML dependency security:** Update js-yaml to the latest compatible 3.15.2
  and 4.3.2 releases. Preserve the APIs used by ESLint, nyc and Mocha while
  adding merge-work limits and the ordered-map CPU fix. CI checks YAML
  configuration loading and the development webpack/ESLint integration.
  Production dependencies are unchanged; see CONTRIBUTING.md for custom
  tooling YAML configuration limits.
- **Test tooling:** Update Mocha to 11.8.0, the latest 11.x release, preserving
  the existing Node.js compatibility range. Mocha 12 requires newer Node.js
  versions and a separate runner migration review. Add CI coverage for serial
  and parallel execution, root hooks, timeout handling and failure reporting.
  Nano ID remains at the latest compatible 3.3.18 release for PostCSS; no
  production dependencies or Nightscout configuration change.
- **PostCSS:** Update to 8.5.28 and its required Nano ID 3.3.18 dependency.
  This includes CSS parsing fixes and tighter restrictions on loading source
  maps referenced by CSS. CI now checks stylesheet output, source-map
  boundaries and sanitizer compatibility. No Nightscout configuration changes
  are required.
- **Dependency security:** Update all `brace-expansion` copies to the latest
  compatible releases (1.1.18, 2.1.4 and 5.0.9), including nested tooling
  dependencies. Keep overrides scoped by major version because older
  `minimatch` consumers require the function export from 1.x/2.x; 5.x uses a
  named `expand` export. CI checks dependency resolution, normal glob matching
  and resource limits to prevent vulnerable or incompatible copies returning.
- **Daily Stats estimated A1c:** Calculate both estimates from the original
  mg/dL readings, correcting inflated results in mg/dL mode. A mean glucose of
  150 mg/dL now displays 6.9% (DCCT) and 51 mmol/mol (IFCC). Switching glucose
  display units gives the same estimates; mmol/L results can change slightly
  because the calculation no longer uses rounded display values.
- **Reports (#8588):** Closely spaced CGM readings no longer cause later valid
  readings to be discarded in a chain. The one-minute filter now compares each
  reading with the last retained reading. Regenerating reports from the same
  historical data may show more readings and different charts, averages and
  range percentages. Five-minute series are unaffected. Range percentages
  continue to count retained readings rather than weight elapsed time.

## [15.0.8] - 2026-09-04

See https://github.com/nightscout/cgm-remote-monitor/releases/tag/v15.0.8

## [15.0.7] - 2026-04-29

### Added

#### UUID/Identifier Handling (REQ-SYNC-072)

- **`UUID_HANDLING` env var** (default: `true`): Feature flag that controls UUID `_id` normalization for treatments and entries.
  - When `true`: UUID values sent as `_id` are extracted to the `identifier` field and a server-generated ObjectId is assigned. GET/DELETE by UUID are routed through the `identifier` field.
  - When `false`: UUID `_id` values are stripped (UUID identity not preserved) and UUID-based queries return empty results.
- **Treatments API**: Loop overrides with UUID `_id` are now normalized correctly, preventing duplicate records (Issue #8450).
- **Entries API**: CGM entries (e.g., Trio) with UUID `_id` are now handled correctly.
- **Scope**: Only UUID values in the `_id` field are affected. Other client identity fields (`syncIdentifier`, `uuid`, `identifier`) are preserved but not modified.

#### Test Infrastructure

- **NODE_ENV=test safety check**: Tests now refuse to run without `NODE_ENV=test`, preventing accidental production database modification.
- Comprehensive test suite for UUID handling behavior across write and read paths.

### Documentation

- Updated README.md with `UUID_HANDLING` and MongoDB pool configuration env vars.
- Added entries schema documentation (`docs/data-schemas/entries-schema.md`).
- Updated treatments schema documentation with identifier normalization behavior.
- Added test environment variables reference to CONTRIBUTING.md.

---

## [15.0.6] - Previous Release

See GitHub releases for prior changelog entries.
