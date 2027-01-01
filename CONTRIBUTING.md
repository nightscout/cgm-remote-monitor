<!-- START doctoc generated TOC please keep comment here to allow auto update -->
<!-- DON'T EDIT THIS SECTION, INSTEAD RE-RUN doctoc TO UPDATE -->
**Table of Contents**

- [Contributing to cgm-remote-monitor](#contributing-to-cgm-remote-monitor)
  - [Design & new features](#design--new-features)
  - [Develop on `dev`](#develop-on-dev)
  - [Style Guide](#style-guide)
  - [Create a prototype](#create-a-prototype)
  - [Submit a pull request](#submit-a-pull-request)
  - [Bug fixing](#bug-fixing)
  - [Comments and issues](#comments-and-issues)
  - [Co-ordination](#co-ordination)
  - [Other Dev Tips](#other-dev-tips)
  - [List of Contributors](#list-of-contributors)
    - [Core developers, contributing developers, coordinators and documentation writers](#core-developers-contributing-developers-coordinators-and-documentation-writers)
    - [Plugin contributors](#plugin-contributors)
    - [List of all contributors](#list-of-all-contributors)

<!-- END doctoc generated TOC please keep comment here to allow auto update -->

# Contributing to cgm-remote-monitor

[![Build Status][build-img]][build-url]
[![Dependency Status][dependency-img]][dependency-url]
[![Coverage Status][coverage-img]][coverage-url]
[![Discord chat][discord-img]][discord-url]

[build-img]: https://img.shields.io/travis/nightscout/cgm-remote-monitor.svg
[build-url]: https://travis-ci.org/nightscout/cgm-remote-monitor
[dependency-img]: https://img.shields.io/david/nightscout/cgm-remote-monitor.svg
[dependency-url]: https://david-dm.org/nightscout/cgm-remote-monitor
[coverage-img]: https://img.shields.io/coveralls/nightscout/cgm-remote-monitor/master.svg
[coverage-url]: https://coveralls.io/r/nightscout/cgm-remote-monitor?branch=master
[discord-img]: https://img.shields.io/discord/629952586895851530?label=discord%20chat
[discord-url]: https://discord.gg/rTKhrqz
[example-env-template]: docs/example-template.env

## Translations

Please visit our [project in Crowdin](https://crowdin.com/project/nightscout) to translate Nightscout. If you want to add a new language, please get in touch with the dev team in [Discord][discord-url].

## Installation for development

Nightscout is a Node.js application. The basic installation of the software for local purposes is:

1. Clone the software to your local machine using git
2. Install Node from https://nodejs.org/en/download/
2. Use `npm` to install Nightscout dependencies by invoking `npm install` in the project directory. Note the
   dependency installation has to be done using a non-root user - _do not use root_ for development and hosting
   the software!
3. Get a Mongo database by either installing Mongo locally, or get a free cloud account from mLab or MongoDB Atlas.
4. Configure Nightscout by copying [`docs/example-template.env`][example-env-template] to `my.env` and run it - see the next chapter in the instructions

## Develop on `dev`

We develop on the `dev` branch. All new pull requests should be targeted to `dev`. The `master` branch is only used for distributing the latest version of the tested sources.

You can get the `dev` branch checked out using `git checkout dev`.

Once checked out, install the dependencies using `npm install`, then copy the included  [`docs/example-template.env`][example-env-template] to `my.env` file and edit the file to include your settings (like the Mongo URL). Leave the `NODE_ENV=development` line intact. Once set, run the site using `npm run dev`. This will start Nightscout in the development mode, with different code packaging rules and automatic restarting of the server using nodemon, when you save changed files on disk. The client also hot-reloads new code in, but it's recommended to reload the website after changes due to the way the plugin sandbox works.

Note the template sets `INSECURE_USE_HTTP` to `true` to enable the site to work over HTTP in local development.

If you want to additionaly test the site in production mode, create a file called `my.prod.env` that's a copy of the dev file but with `NODE_ENV=production` and start the site using `npm run prod`.

## REST API

Nightscout implements a REST API for data syncronization. The API is documented using Swagger. To access the documentation for the API, run Nightscout locally and load the documentation from /api-docs (or read the associated swagger.json and swagger.yaml files locally).

Note all dates used to access the API and dates stored in the objects are expected to comply with the ISO-8601 format and be deserializable by the Javascript Date class. Of note here is the dates can contain a plus sign which has a special meaning in URL encoding, so when issuing requests that place dates to the URL, take special care to ensure the data is properly URL encoded.

## Design & new features

If you intend to add a new feature, please allow the community to participate in the design process by creating an issue to discuss your design. For new features, the issue should describe what use cases the new feature intends to solve, or which existing use cases are being improved.

Note Nightscout has a plugin architecture for adding new features. We expect most code for new features live inside a Plugin, so the code retains a clear separation of concerns. If the Plugin API doesn't implement all features you need to implement your feature, please discuss with us on adding those features to the API. Note new features should under almost no circumstances require changes to the existing plugins.

## Style Guide

Some simple rules that will make it easier to maintain our codebase:

* All indenting should use 2 space where possible (js, css, html, etc).
* Include a space before function parameters, such as: `function boom (name, callback) { }`, this makes searching for function calls easier.
* Name your callback functions, such as `boom('the name', function afterBoom ( result ) { }`.
* Don't include author names in the header of your files, if you need to give credit to someone else do it in the commit comment.
* Use single quotes.
* Use the comma first style, for example:

  ```javascript
  var data = {
    value: 'the value'
    , detail: 'the details...'
    , time: Date.now()
  };
  ```

If in doubt, format your code with `js-beautify --indent-size 2 --comma-first  --keep-array-indentation --space-after-named-function`

## Create a prototype

Fork cgm-remote-monitor and create a branch. You can create a branch using `git checkout -b wip/add-my-widget`. This creates a new branch called `wip/add-my-widget`.  The "`wip`" stands for work-in-progress and is a common prefix so that we know what to expect when reviewing many branches.

## Submit a pull request

When you are done working with your prototype, it can be tempting to post on popular channels such as Facebook.  We encourage contributors to submit their code for review, debate, and release before announcing features on social media.

This can be done by checking your code `git commit -avm 'my improvements are here'`, the branch you created back to your own fork. This will probably look something like `git push -u origin wip/add-my-widget`.

Now that the commits are available on github, you can click on the compare buttons on your fork to create a pull request.  Make sure to select [Nightscout's `dev` branch](https://github.com/nightscout/cgm-remote-monitor/tree/dev).

We assume all new Pull Requests are at least smoke tested by the author and all code in the PR actually works. Please include a description of what the features do and rationalize why the changes are needed.

If you add any new NPM module dependencies, you have to rationalize why they are needed - we prefer pull requests that reduce dependencies, not add them. Before releasing a a new version, we check with `npm audit` if our dependencies don't have known security issues. 

When adding new features that add configuration options, please ensure the `README` document is amended with information on the new configuration.

## Bug fixing

If you've fixed a bug, please consider adding a unit test to the `/tests` folder that reproduces the original bug without the change.

Try to identify the root cause of the issue and fix the issue. Pull requests that simply add null checks to hide issues are unlikely to be accepted.

This can be done by committing your code `git commit -avm 'my
improvements are here'`, and pushing it to the branch you created on your own
fork. This will probably look something like
`git push -u origin wip/add-my-widget`.

Please include instructions how to test the changes.

## Comments and issues

We encourage liberal use of the comments, including images where appropriate.

## Co-ordination

We primarily use GitHub's ticketing system for discussing PRs and bugs, and [Discord][discord-url] for general development chatter.

We use git-flow, with `master` as our production, stable branch, and `dev` is used to queue up for upcoming releases.  Everything else is done on branches, hopefully with names that indicate what to expect.

Once `dev` has been reviewed and people feel it's time to release, we follow the git-flow release process, which creates a new tag and bumps the version correctly.  See sem-ver for versioning strategy.

Every commit is tested by travis.  We encourage adding tests to validate your design.  We encourage discussing your use cases to help everyone get a better understanding of your design.

## Running Tests Locally

Tests **require** `NODE_ENV=test` to protect production databases from accidental destruction. If this variable is not set, tests will refuse to run and exit with an error.

```bash
# Run all tests
NODE_ENV=test npm test

# Run only unit tests (parallel, fast)
NODE_ENV=test npm run test:unit

# Run only integration tests (sequential, needs MongoDB)
NODE_ENV=test npm run test:integration

# Run specific test files
NODE_ENV=test npm test -- --grep "treatments"
```

### Test tiers

`tests/tiers.json` puts every test file in exactly one tier and says how each
tier runs; `npm run test:<tier>` runs one, and `npm run test:all` runs every
tier except `browser`.

| Tier | What belongs there |
|---|---|
| `unit` | passes with no MongoDB reachable; runs in parallel |
| `dom` | uses `tests/fixtures/secure-jsdom.js`, no MongoDB; runs serially |
| `dependency` | checks a third-party package's behaviour |
| `core` | `tests/client-core/` |
| `harness` | tests of the test tooling itself |
| `integration` | needs MongoDB; runs after `00_production-safety` and before `XX_clean` |
| `stress` | concurrency tests, bracketed the same way |
| `browser` | real-browser tests (see below) |

A new test file must be added to a tier. `npm run test:tiers` checks that
every test file is in exactly one tier, that no tier entry is stale, and that
every test reaches some source file through `require` or a path string. A test
that exercises code the graph cannot see (a child process, a package) says
what it covers on a line of its own:

```js
// covers: package-lock.json
```

Unknown tier names, missing explicit test files and files outside the requested
tiers fail with a nonzero exit status before any tests run. Empty automatic
affected-test selections and empty stdin pipelines remain successful no-ops.

`TEST_SHUFFLE_SEED=<integer>` runs each tier's files in a seeded random order,
keeping a tier's first and last files in place, and prints the seed. Running
again with the same seed replays the order, so a failure that depends on which
file ran before it can be reproduced:

```bash
TEST_SHUFFLE_SEED=8839 npm run test:integration
```

### Inner-loop selection

```bash
# Tests within 4 require hops of the last 10 commits and uncommitted work
npm run test:affected
npm run test:affected -- --since official/dev --why   # what this branch changes, with reasons
npm run test:affected -- --depth 10                   # every implicated test

# A seeded random sample; the seed is printed so a failure can be replayed
npm run test:smoke -- 12
npm run test:smoke -- 12 --seed 7
```

Both print the selection on stderr; `node scripts/test-select.js affected`
without `--run` prints the files on stdout for another runner. The selection is
static, so run the full suite before pushing.

### Advanced Test Scripts

Run `npm run test:dependencies` to check dependency resolution and compatibility
without MongoDB. This includes Mocha subprocess checks for serial and parallel
execution, root hooks, timeouts, assertion diffs and failure exit codes. The
fixtures deliberately fail in child processes; the parent checks that those
failures are reported correctly.

The dependency checks also exercise YAML configuration loading in ESLint, nyc
and Mocha, plus parser resource limits. Custom tooling YAML files must keep
each merge sequence (`<<: [...]`) to at most 100 entries; the default merge-work
budget is 10,000 across a parse call, counting source mappings and their keys.
For Mocha YAML configuration, write numeric options as `5000`, not `5_000`:
js-yaml 4.2 and later treat numbers containing underscores as strings.
CI also runs `NODE_ENV=development npm run bundle-dev` to validate the webpack
lint integration.

DOMPurify is a development-only reference in the real-browser sanitizer
comparison suite; production sanitization uses `sanitize-html`. jsdom and
its old test harness have been removed. Browser parsing, output safety,
authentication, forms, charts and reports run against actual browser APIs.

After `npm ci`, install the pinned browser explicitly and run:

```sh
npx --no-install playwright-core install chromium
npm run test:browser
```

Use `NIGHTSCOUT_TEST_BROWSER=firefox` or `webkit` after installing that engine.
Ordinary CI runs all three browser engines once on Node 26. Server compatibility
uses the Node 22.24.0/26 and MongoDB 5.0/8.0 edges, each tested once (below),
plus the two transitional required lanes. Browser downloads are separate from ordinary npm installs
and production deployment. See the [browser test specification](docs/test-specs/browser-tests.md)
for isolation, coverage boundaries and additional test-tool disk/RAM costs.

### CI coverage and manual release checks

Ordinary and release PRs run these validation jobs:

| Job | Lanes | What runs |
|---|---|---|
| Tests without a database | Node 22.24.0 and 26, no MongoDB | the `unit`, `dom`, `dependency`, `core` and `harness` tiers, the tier map check and the dependency check |
| Run Tests | (22.24.0, MongoDB 8.0) and (26, MongoDB 5.0), plus the two required lanes | the `integration` and `stress` tiers, then the pruned runtime check |
| Maintained MongoDB | Node 26 against MongoDB 8.0.29 | the whole suite in one process (`test-ci`) and `test:core` |
| Browser tests | chromium, firefox, webkit on Node 26 | the `browser` tier |
| Windows build | Node 24 on pull requests and manual runs | clean install, production build and cross-spawn/Terser dependency check |
| npm 12, Docker (amd64, arm64), CodeQL | one each | install, build and image start-up |
| Tests pass | one | succeeds only if every job above succeeded or was skipped |

The main lanes test the diagonal: each Node edge and each MongoDB edge runs
once, and the newest pair runs in Maintained MongoDB. Each diagonal lane also
takes one other setting at its non-default value: one runs in
`TZ=America/Los_Angeles`, a zone with daylight saving time, and the other runs
the test files in an order seeded by the run id. The seed is printed in the
log; `TEST_SHUFFLE_SEED=<seed>` replays it locally. Tests without a database
take the same two settings the other way round, so each Node edge runs each
setting once.

Two lanes preserve the required check names `Run Tests (24, 6)` and
`Run Tests (22, 6)`. Once branch protection requires `Tests pass` instead, they
can be removed. MongoDB 4.4 remains unsupported and has no CI lane. The MongoDB
8.0 jobs run on `ubuntu-22.04`: MongoDB 8.0 refuses to start on Linux 6.19 to
7.0.13 ([SERVER-121912](https://jira.mongodb.org/browse/SERVER-121912)), and
`ubuntu-24.04` moved to Linux 7.0. The MongoDB wait step prints each runner's
kernel. No
individual test cases are dropped.

Images are published only by these pushes, and each waits for `Tests pass`:

| Push | Docker Hub tags |
|---|---|
| `dev` | `nightscout/cgm-remote-monitor:dev_<sha>` and `:latest_dev` |
| a release tag `v<version>` | `:<version>`, and `:latest` when it is the newest release |
| a `preview/<name>` branch | `nightscout/cgm-remote-monitor:preview-<name>-<sha>` and `:preview-<name>` (or the image the repository variable `DOCKER_PREVIEW_IMAGE` names, when set); a preview tag is never a version, `latest` or `dev` tag |

A push to `master`, a pull request and a manual run publish nothing. A release
tag does not rebuild: it re-tags the `dev_<sha>` image whose files are the
tagged commit's, so merge `dev` into `master` unchanged and tag after that
`dev` push has published. The tag must name `package.json`'s version, and a
version already on Docker Hub is never replaced. Preview branches can only be
created by people with write access, so a pull request from a fork reaches a
preview image only after a maintainer pushes its code to one. The jobs that
log in to Docker Hub run in the `docker-hub` environment.

Before a release, use **Actions → CI test and publish Docker image → Run
workflow**, select the candidate ref and leave **extended** enabled. This tests
all six Node selectors (the patched floor and latest patch on each of 22/24/26)
against both MongoDB 5.0 and 8.0, plus the two transitional required lanes (14
server jobs), the tiers without a database on all six selectors, and all three
browsers on every selector (18 browser jobs). Both native Docker images are
built and smoke-tested. The maintained-MongoDB lane also runs
in both manual modes. Manual runs never publish images. The **Weekly extended
tests** workflow starts the same extended run on `dev` every Monday.
CodeQL can be run separately on the same ref through its own Run workflow
control. GitHub exposes manual dispatch after the workflow configuration
reaches the default branch.

Superseded PR runs cancel automatically; push, manual and scheduled runs have
separate groups so deployment or release checks are not cancelled. Coordinate
protection rules on both `dev` and `master` before deleting a required context.

Socket.IO checks use disposable loopback servers without MongoDB. Node-client
and parser checks run in `test:dependencies`; actual served-browser clients
run in `test:browser`, with both polling/WebSocket transports and repeated
reconnection. The parser override does not rewrite the prebuilt browser
client, so both paths remain required.

The fast-uri dependency checks resolve Ajv through each installed consumer
(webpack, webpack-dev-middleware, minimizer-webpack-plugin and ajv-formats).
They exercise external references, escaped JSON pointers and case-sensitive
schema IDs, as well as URI security boundaries. Keep the fast-uri override
scoped to 3.x while these consumers require it; a 4.x migration changes Unicode
encoding and removes deprecated TypeScript aliases.

The ip-address dependency checks exercise MongoDB's installed SOCKS client
against a temporary loopback SOCKS5 fixture. They verify IPv4, IPv6 and hostname
requests, fragmented IPv6 replies and data exchange over two connections.
The fixture needs neither an external proxy nor MongoDB; the normal application
suite separately exercises the database driver.

For diagnosing test issues and ensuring reliability:

```bash
# Run stress tests for concurrent write operations
NODE_ENV=test npm run test:stress

# Detect flaky tests by running multiple iterations
NODE_ENV=test npm run test:flaky           # Default iterations
NODE_ENV=test npm run test:flaky:quick     # 3 iterations
NODE_ENV=test npm run test:flaky:thorough  # 20 iterations

# Run specific flaky test harnesses
NODE_ENV=test npm run test:flaky:entries   # Entries isolation tests
NODE_ENV=test npm run test:flaky:socket    # Socket isolation tests

# Enable timing warnings to find slow tests
NODE_ENV=test npm run test:timing
```

You can create a `my.test.env` file based on `ci.test.env` for local testing:

```bash
source my.test.env && npm test
```

### Test Environment Variables

These variables control test behavior and MongoDB connection pooling:

| Variable | Purpose | Default |
|----------|---------|---------|
| `NODE_ENV=test` | **Required** - Enables test mode, prevents production DB access | - |
| `MONGO_POOL_SIZE` | MongoDB connection pool size | 5 |
| `MONGO_MIN_POOL_SIZE` | Minimum pool connections to keep open | 0 |
| `MONGO_MAX_IDLE_TIME_MS` | Max idle time (ms) before closing connection | 30000 |
| `AUTH_FAIL_DELAY` | Delay (ms) after auth failure (test speedup) | 5000 |

For CI or resource-constrained environments, adjust pool size:

```bash
MONGO_POOL_SIZE=3 MONGO_MIN_POOL_SIZE=1 npm test
```

## Other Dev Tips

* Join the [Discord chat][discord-url].
* Get a local dev environment setup if you haven't already.
* Try breaking up big features/improvements into small parts.  It's much easier to accept small PR's.
* Create tests for your new code as well as the old code.  We are aiming for a full test coverage.
* If you're going to be working in old code that needs lots of reformatting, consider doing it as a separate PR.
* If you can find others to help test your PR, it will help get them merged in sooner.
 
## List of Contributors  

We welcome new contributors. We do not only need core contributors. Regular or one time contributors are welcomed as well.
Also if you can't code, it's possible to contribute by improving the documentation or by translating Nightscout in your own language

### Core developers, contributing developers, coordinators and documentation writers

[@andrew-warrington]: https://github.com/andrew-warrington
[@apanasef]: https://github.com/apanasef
[@bewest]: https://github.com/bewest
[@danamlewis]: https://github.com/danamlewis
[@diabetlum]: https://github.com/diabetlum
[@herzogmedia]: https://github.com/herzogmedia
[@jamieowendexcom ]: https://github.com/jamieowendexcom 
[@janrpn]: https://github.com/janrpn
[@jasoncalabrese]: https://github.com/jasoncalabrese 
[@jizhongwen]: https://github.com/jizhongwen
[@jpcunningh]: https://github.com/jpcunningh
[@jweismann]: https://github.com/jweismann
[@komarserjio]: https://github.com/komarserjio
[@LuminaryXion]: https://github.com/LuminaryXion
[@mcdafydd]: https://github.com/mcdafydd
[@mdomox]: https://github.com/mdomox
[@MilosKozak]: https://github.com/MilosKozak
[@oteroos]: https://github.com/oteroos
[@PieterGit]: https://github.com/PieterGit
[@rarneson]: https://github.com/rarneson
[@rickfriele]: https://github.com/rickfriele
[@scottleibrand]: https://github.com/scottleibrand
[@sulkaharo]: https://github.com/sulkaharo
[@tynbendad]: https://github.com/tynbendad
[@unsoluble]: https://github.com/unsoluble
[@viderehh]: https://github.com/viderehh
[@OpossumGit]: https://github.com/OpossumGit
[@Bartlomiejsz]: https://github.com/Bartlomiejsz

| Contribution area                     | List of contributors |
| ------------------------------------- | ---------------------------------- |
| Core developers:                      | [@jasoncalabrese] [@MilosKozak] [@PieterGit] [@sulkaharo] | 
| Former Core developers: (not active): | [@bewest] |
| Contributing developers:              | [@jpcunningh] [@scottleibrand] [@komarserjio] [@jweismann] |
| Issue/Pull request coordination:      | Please volunteer |
| Cleaning up git fork spam:            | Please volunteer |
| Documentation writers:                | [@andrew-warrington] [@unsoluble] [@tynbendad] [@danamlewis] [@rarneson] |

### Plugin contributors

| Contribution area                     | List of developers   | List of testers
| ------------------------------------- | -------------------- | -------------------- |
| [`alexa` (Amazon Alexa)](README.md#alexa-amazon-alexa)| [@inventor96] | Please volunteer |
| [`ar2` (AR2 Forecasting)](README.md#ar2-ar2-forecasting)| Please volunteer | Please volunteer |
| [`basal` (Basal Profile)](README.md#basal-basal-profile)| Please volunteer | Please volunteer |
| [`boluscalc` (Bolus Wizard)](README.md#boluscalc-bolus-wizard)| Please volunteer | Please volunteer |
| [`bridge` (Share2Nightscout bridge)](README.md#bridge-share2nightscout-bridge)| Please volunteer | Please volunteer |
| [`bwp` (Bolus Wizard Preview)](README.md#bwp-bolus-wizard-preview)| Please volunteer | Please volunteer |
| [`cage` (Cannula Age)](README.md#cage-cannula-age)| [@jpcunningh] | Please volunteer |
| [`careportal` (Careportal)](README.md#careportal-careportal)| Please volunteer | Please volunteer |
| [`cob` (Carbs-on-Board)](README.md#cob-carbs-on-board)| Please volunteer | Please volunteer |
| [`cors` (CORS)](README.md#cors-cors)| Please volunteer | Please volunteer |
| [`delta` (BG Delta)](README.md#delta-bg-delta)| Please volunteer | Please volunteer |
| [`devicestatus` (Device Status)](README.md#devicestatus-device-status)| Please volunteer | Please volunteer |
| [`direction` (BG Direction)](README.md#direction-bg-direction)| Please volunteer | Please volunteer |
| [`errorcodes` (CGM Error Codes)](README.md#errorcodes-cgm-error-codes)| Please volunteer | Please volunteer |
| [`food` (Custom Foods)](README.md#food-custom-foods)| Please volunteer | Please volunteer |
| [`googlehome` (Google Home/DialogFlow)](README.md#googlehome-google-homedialogflow)| [@mdomox] [@rickfriele] [@inventor96] | [@mcdafydd] [@oteroos] [@jamieowendexcom] | 
| [`iage` (Insulin Age)](README.md#iage-insulin-age)| Please volunteer | Please volunteer |
| [`iob` (Insulin-on-Board)](README.md#iob-insulin-on-board)| Please volunteer | Please volunteer |
| [`loop` (Loop)](README.md#loop-loop)| Please volunteer | Please volunteer |
| [`mmconnect` (MiniMed Connect bridge)](README.md#mmconnect-minimed-connect-bridge)| Please volunteer | Please volunteer |
| [`openaps` (OpenAPS)](README.md#openaps-openaps)| Please volunteer | Please volunteer |
| [`profile` (Treatment Profile)](README.md#profile-treatment-profile)| Please volunteer | Please volunteer |
| [`pump` (Pump Monitoring)](README.md#pump-pump-monitoring)| Please volunteer | Please volunteer |
| [`rawbg` (Raw BG)](README.md#rawbg-raw-bg)| [@jpcunningh] | Please volunteer |
| [`sage` (Sensor Age)](README.md#sage-sensor-age)| [@jpcunningh] | Please volunteer |
| [`simplealarms` (Simple BG Alarms)](README.md#simplealarms-simple-bg-alarms)| Please volunteer | Please volunteer |
| [`speech` (Speech)](README.md#speech-speech)| [@sulkaharo] | Please volunteer |
| [`timeago` (Time Ago)](README.md#timeago-time-ago)| Please volunteer | Please volunteer |
| [`treatmentnotify` (Treatment Notifications)](README.md#treatmentnotify-treatment-notifications)| Please volunteer | Please volunteer |
| [`upbat` (Uploader Battery)](README.md#upbat-uploader-battery)| [@jpcunningh] | Please volunteer |
| [`xdrip-js` (xDrip-js)](README.md#xdrip-js-xdrip-js)| [@jpcunningh] | Please volunteer |

### List of all contributors
| Contribution area                     | List of contributors |
| ------------------------------------- | -------------------- |
| All active developers: | [@jasoncalabrese] [@jpcunningh] [@jweismann] [@komarserjio] [@mdomox] [@MilosKozak] [@PieterGit] [@rickfriele] [@sulkaharo] [@unsoluble]
| All active testers/documentors: | [@danamlewis] [@jamieowendexcom] [@mcdafydd] [@oteroos] [@rarneson] [@tynbendad] [@unsoluble]
| All active translators: | [@apanasef] [@jizhongwen] [@viderehh] [@herzogmedia] [@LuminaryXion] [@OpossumGit]


Development hot updates use webpack-dev-middleware for both assets and the
`/__webpack_hmr` event stream. Compile errors use its overlay; successful updates
preserve unsaved input without automatic reload fallback. See the
[webpack/HMR review](docs/test-specs/webpack-refresh.md) for migration and
regression coverage.

Lint configuration is maintained in `eslint.config.cjs`. `npm run lint` reports
CLI rule severities; development webpack builds display the same diagnostics as
non-blocking warnings. Existing lint debt and the public-API integration are
documented in the [ESLint modernization review](docs/test-specs/eslint-modernization.md).

Application lint is now a required step in the existing Node 22/MongoDB 5.0.32
CI job. Run `npm run lint` before submitting application changes. Errors fail
the check; the remaining security warnings are retained for individual review.
See the [lint cleanup evidence](docs/test-specs/lint-cleanup.md).
