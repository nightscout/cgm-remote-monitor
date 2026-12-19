# Modernization completion evidence

This record preserves the original integration branch's M01–M30 evidence.
Its dated results do not establish completion or release readiness of today's
cut 5. The maintainer owns the manual production, vendor-account, Atlas IAM
and physical-device checks; none is claimed passed here.

## Current cut 5 scope, 26 October 2026

#8605 is the remaining cut 5 PR against dev, synchronized through `09d0def8`
by `246f2274`. Cuts 1–4 and subsequent dev changes already contain much of the
original plan. The remaining production work upgrades Express 5/Helmet 8,
Axios 1, EJS 6, entities 8, MIME types 3 and Swagger UI 5; migrates APNs to 8
and notification caching to `@cacheable/node-cache` with its compatibility
adapter; replaces the used Pushover SDK subset; and upgrades Loopalyzer to
Flot 4. The notification callbacks snapshot dispatch/acknowledgement state.
There is no new database schema or multitenancy implementation in this scope.

In October 2026, cut 5 required Node `^22.23.4 || ^24.22.1 || >=26.12.1`
and used Node 24.22.1 in Docker. See the [runtime upgrade guide](../runtime-upgrade.md)
for the current requirements.

Moment and the selected jQuery/UI modules remain deliberate
retain decisions. jsdom is again present for dev's active DOM regressions, and
25 top-level dependency overrides remain: the historical retirement and
zero-override statements are not current graph claims.

A fresh audit on both current dev and this branch reports two affected package
records, `@parse/node-apn` and `node-forge`, for
[GHSA-86w9-cpqp-85rv](https://github.com/advisories/GHSA-86w9-cpqp-85rv), with no
published fix. The inspected APNs client uses Forge for credential parsing and
fingerprinting; no signature-verification call was found in that client. This
is a scoped code observation, not a general safety guarantee. Do not suppress
the advisory or describe the current installation as having zero advisories.

The report-widget comparison is historical research, no longer required CI.
Its optional script loads the old pie plugin only in an isolated page; required
browser tests exercise the production D3 reports and Flot Loopalyzer instead.
Artifact actions retain dev's commit pins and lint runs once on the floor lane.

All measurements below belong to their recorded baseline/build/runtime. They
are not incremental benefits measured against today's dev. Fresh hosted CI,
CodeQL and Docker checks must pass on the proposed cut 5 merge. Live Pushover
delivery/acknowledgement/cancellation, alarm suppression over its real time
window, APNs delivery to a phone, and deployment/rollback remain unverified.

Follow-up local validation on Node 24.22.1: the complete backend suite passes
4,283 cases with three pending against an owned loopback MongoDB 8.0.29;
dependency tests pass 368 with two pending; client-core passes 319; application
lint has zero errors and 18 warnings. The Swagger opt-out passes in the checkout
path containing spaces, and removing or enabling that root policy fails the
test. The optional historical pie experiment passes in Chromium, Firefox and
WebKit with its plugin isolated from the production entry. Workflow parsing
verifies pinned remote actions, unchanged dev matrices and one floor lint step.
`npm ls --all` passes under npm 11.19.0 without changing the lockfile; npm 11.6.2
reports override conflicts on both dev and cut 5.

The preceding review of `246f2274` passed the production build, 650 Chromium
cases and 334 installed connector cases. This follow-up changes CI, research
tooling, a test fixture and documentation only; application sources and the
dependency graph are unchanged. These local results do not replace fresh
hosted checks or the manual acceptance work above.

Hosted follow-up on `ad56423d`: all backend, npm 12, Docker, Chromium, WebKit,
CodeQL and owned database upgrade/recovery checks passed. Firefox logged all
650 cases passing but its job was cancelled by the ten-minute job limit before
the command/evidence steps could complete. Browser jobs now allow fifteen
minutes for setup, production build, the full suite and evidence collection.
Individual test deadlines, assertions and the CI matrix are unchanged; this
adjusts the total job budget rather than retrying or skipping failing tests.
Fresh hosted validation is still required on the resulting head.

The older Firefox failure in run `40347964386` also exposed a separate
configuration gap: the date-candidate probe launched Firefox without the
root-owned `HOME` already supplied to the suite and editor probe. Firefox
refused `/github/home`, which belongs to the host runner's user. The same
`HOME=/root` is now supplied to that probe; the dependency installation and
other action environments are unchanged. The historical pie-probe failure
and this Firefox launch failure are distinct causes.

## Dev synchronization, 9 September 2026

The integration branch now incorporates dev `a8888f0d` (#8726). Routine server
and connector diagnostics default to quiet, with `DEBUG_LOGGING` and
`CONNECT_DEBUG` documented in the README. The merge retains the current
`DEBUG_MINIFY` deprecation notice, lazy connector loading, legacy credential
migration/error handling and teardown registration.

The connector pins had diverged. Pinning dev's `234d47c` directly would discard
the eight commits leading to modernization's `51b6e6e`, including MiniMed data
contracts and shutdown cleanup. The combined connector archive is now
[`b77e5bb7a08a677f008af93335c04aa726436245`](https://github.com/nightscout/nightscout-connect/commit/b77e5bb7a08a677f008af93335c04aa726436245),
a merge of those exact revisions. It preserves both changes without advancing
either upstream target branch. The lockfile changes only the connector URL and
integrity; the historical footprint measurements below have not been rerun for
this logging integration.

Fresh local checks pass on Node 22.23.2 and 24.20.0: 61 focused Nightscout
logging/data-loader/connector/migration cases and all 116 installed connector
cases per floor. The connector checks also verify that stopping a connector
with either logging setting removes its listeners and prevents later output.
The incoming boot-listener test now captures the native boot sequence instead
of importing the retired `bootevent` package. Node 22 clean installation and
production build, 283 client-core cases and 305 dependency cases pass; lint has
zero errors and the same 16 warnings. Fresh parent CI must validate the merged
branch across the full runtime, database, browser and Docker matrix.

## Comparison identity and scope

The original audit baseline is `9205ea300b9a6981ad8f16223c69620dd3c1c830`.
The final combined runtime contains #8717 (maintained cache), #8718 (database
rehearsal), #8719 (Flot/widget decision) and #8720 (Connect shutdown pin).
Raw [graph/image/bundle identities](../audits/final-modernization/graph-image-bundles.json)
record exact commits, lock/build hashes and runtime. Later report-test and
measurement-fixture changes do not change the measured production graph.
These are fresh combined comparisons, not sums of historical slice savings.

## Installation and images

| Metric | Baseline | Combined branch |
| --- | ---: | ---: |
| Production declarations | 65 | 37 |
| Development declarations | 20 | 24 |
| Locked package paths | 1,033 | 793 |
| Production-classified paths | 677 | 282 |
| Full installed file bytes (macOS) | 173,663,680 | 195,943,381 |
| Pruned installed file bytes (Linux image) | 101,704,501 | 64,135,556 |
| Runtime image bytes (uncompressed) | 279,203,413 | 239,443,787 |

Full development installation grows because test/build tools are measured too.
Filesystem counts exclude .cache/.bin and the hidden npm lock; they are file
lengths, not allocated disk space or RAM. Both images were freshly built with
`docker build --no-cache`, Node 22.23.2, Linux arm64, on the same Docker engine.
Observed single build durations were 36.58 and 18.00 seconds. Network/cache/order
and host scheduling affect these observations; no repeatable build-speed claim
or compressed-registry transfer claim is made. Hosted CI separately validates
native amd64 and arm64 images and real application startup.

Both [full](../audits/final-modernization/audit.json) and
[production](../audits/final-modernization/prod-audit.json) npm audits report zero
advisories on the final graph. Advisory absence is not proof of universal safety.

## Whole-server probes

Seven matched fresh processes per graph/configuration on each exact Node floor,
macOS arm64, owned empty MongoDB 8.0.29 database, production bundles, ten local
status requests and forced GC. Connect enabled uses an owned loopback source;
other remote providers are disabled. These are startup/short request workloads,
not representative patient-data or long-running production soak results.

| Node / Connect | Post-GC heap bytes, baseline → combined | Loaded modules | Startup median ms | Request median ms |
| --- | --- | --- | --- | --- |
| 22 / disabled | 45,571,056 → 26,387,688 | 1263 → 719 | 343.7 → 193.9 | 1.201 → 1.388 |
| 22 / enabled | 46,554,000 → 33,290,792 | 1263 → 817 | 372.2 → 257.9 | 1.456 → 1.418 |
| 24 / disabled | 46,687,184 → 27,232,264 | 1263 → 719 | 351.9 → 190.4 | 0.788 → 0.885 |
| 24 / enabled | 47,694,056 → 34,331,000 | 1263 → 817 | 364.0 → 260.4 | 0.836 → 0.955 |

Raw [Node 22](../audits/final-modernization/server-node22.json) and
[Node 24](../audits/final-modernization/server-node24.json) include every sample,
RSS, latency, active resource and listener count. Short request latency does not
improve consistently; no throughput claim is made. Earlier owned provider,
notification-cache and connector cycle/retainer probes explain scoped ownership
changes; their savings must not be added to this measured total. Shutdown tests
prove that connector-owned listeners and pending output waits are released;
already-issued database writes are not cancelled.

## Browser transfer and workload

The baseline serves a single application bundle to the five application pages.
The combined branch shares a narrower dashboard bundle plus page entries.
Measured with the same Node 22 zlib and gzip level 9:

| Bundle | Baseline gzip bytes | Combined gzip bytes |
| --- | ---: | ---: |
| app | 496,510 | 305,212 |
| reports | part of app | 56,591 |
| admin | part of app | 7,926 |
| profile | part of app | 6,834 |
| food | part of app | 5,316 |
| clock | 61,784 | 62,703 |

The five application entries total 381,879 gzip bytes; clock is standalone and
excluded from that sum. Each specialized page loads app plus its own entry.
Clock grows slightly; no universal per-entry reduction is claimed.

Seven paired cold-start samples per page (Chromium 153, 576 glucose records,
48 treatments, 300 foods, one profile) pass the existing startup/heap limits.
Seven paired service-worker journeys visit all five pages then revisit each;
cached revisits make zero bundle requests. Median completed response body bytes
fall from 1,651,030 to 1,359,001 and non-polling requests from 203 to 178.
[Startup](../audits/final-modernization/browser-startup.json) and
[journey](../audits/final-modernization/browser-journey.json) evidence includes
raw timing, DOM, heap, transfer and build identities. Timings vary by page;
the dashboard median is slightly higher within the matched variation limit.
These historical measurements used the then-current fixture query-credential
option. The security follow-up removes that option: measurement browser contexts
now send the fixed fixture credential in a header, so the unchanged baseline can
still authenticate. Production authentication is untouched; the original raw
measurements/source hashes remain a record of their original implementation.

## Validation and handoff

Final local validation passed on actual Node 22.23.2 and 24.20.0: 2,120 backend
cases (one existing pending), 283 client-core, 305 dependency and 87 installed
connector cases per floor. Lint has zero errors and 16 existing warnings. Clean
installs/production builds and both pruned npm-start/config-import/routes/assets
checks passed, including Unicode SCRAM success and wrong-password rejection.
Node 24 development and production rebuilds passed; backend cases exercise HMR
contracts. Hosted checks cover all retained Node/Mongo combinations, replica
failover, current Chromium/Firefox/WebKit, npm 12, CodeQL and both image arches.
The database job upgrades owned MongoDB 5→6→7→8 volumes and verifies fresh-volume
restores of original and final backups through authenticated Nightscout APIs.
Current-head hosted results and exact merge-tree/artifact verification must pass
before the final child merges. #8605's final merge is checked against fresh dev.

M22 now preserves proxy compatibility by default after the Kubernetes production trial; direct-only and explicit proxy trust remain opt-in. See the
[configuration guide](../proposals/trusted-proxy-migration.md). M25 retains the
bounded profile reference cache and uses maintained notification caching with
explicit clone/expiry semantics. Notification keys remain TTL-bound rather than
silently evicting live acknowledgements. M27 retains narrowed Moment; M28 retains
selected jQuery UI/jQuery and upgrades Flot after characterization. These are
completed decisions with review triggers, not unfinished compulsory rewrites.

Maintainer handoff: verify the edge-managed proxy boundary or configure optional explicit trust, and verify runtimes; run the branch in
the intended production environment; validate vendor accounts/Atlas IAM where
used, upgrade/rollback with a known-good artifact and backup, and physical devices
including Safari/VoiceOver. No extra MongoDB retirement or automatic dev merge is
authorized. Keep #8605 draft and #8328 open through that handoff/integration.

Rollback uses the known-good deployment artifact and its runtime/configuration;
follow the database backup recovery guide rather than running older MongoDB
binaries against an upgraded data directory. Preserve authentication/storage,
profile/therapy and notification behavior checks when rolling back.

## Reproduction

Use isolated installed/built baseline and candidate worktrees, the same exact
Node executable, a disposable MongoDB fixture database and fresh output paths.
Run CPU/heap probes sequentially on an otherwise idle host. Never substitute a
production URI for the owned fixture.

```sh
npm ci
npm audit --json
npm audit --omit=dev --json
node tools/measure-installed-files.js
node tools/measure-page-bundles.js
python3 tools/audits/connect-server-probes.py /path/to/baseline . /tmp/new-server-evidence \
  --node /path/to/node --mongo-uri mongodb://127.0.0.1:27017/owned_fixture --port 17349
node tools/measure-page-startup.js /path/to/baseline 7 all
node tools/measure-page-journey.js /path/to/baseline 7
docker build --no-cache --progress=plain -t nightscout-owned-comparison .
docker image inspect nightscout-owned-comparison
```

Keep each image/lock/build identity alongside the raw output. The complete
build/install procedure, workload and limits are versioned in the linked tools;
changing gzip implementations can change byte counts, so use the recorded Node
zlib when comparing historical bundle measurements.
