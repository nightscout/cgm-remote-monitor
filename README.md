Nightscout Web Monitor (a.k.a. cgm-remote-monitor)
==================================================

![nightscout horizontal](https://cloud.githubusercontent.com/assets/751143/8425633/93c94dc0-1ebc-11e5-99e7-71a8f464caac.png)

[![Build Status][build-img]][build-url]
[![Coverage Status][coverage-img]][coverage-url]
[![Discord chat][discord-img]][discord-url]

This acts as a web-based CGM (Continuous Glucose Monitor) to allow
multiple caregivers to remotely view a patient's glucose data in
real time.  The server reads a MongoDB which is intended to be data
from a physical CGM, where it sends new SGV (sensor glucose values) as
the data becomes available.  The data is then displayed graphically
and blood glucose values are predicted 0.5 hours ahead using an
autoregressive second order model.  Alarms are generated for high and
low values, which can be cleared by any watcher of the data.

# Looking for documentation?

## End user?

Nightscout documentation is currently split to two locations. This page lists all the configuration options in
Nightscout and is useful for users who've already gone through the installation process. IF you're looking
for the documentation that looks like it's written for non-programmers, that's located at [nightscout.github.io](https://nightscout.github.io/).

Older documentation is available at [nightscout.info](http://nightscout.info).

## Developer?

See [CONTRIBUTING.md](CONTRIBUTING.md)

## [#WeAreNotWaiting](https://twitter.com/hashtag/wearenotwaiting?src=hash&vertical=default&f=images) and [this](https://vimeo.com/109767890) is why.

[build-img]: https://img.shields.io/github/actions/workflow/status/nightscout/cgm-remote-monitor/main.yml
[build-url]: https://github.com/nightscout/cgm-remote-monitor/actions/workflows/main.yml
[coverage-img]: https://img.shields.io/coveralls/nightscout/cgm-remote-monitor/dev.svg
[coverage-url]: https://coveralls.io/github/nightscout/cgm-remote-monitor?branch=dev
[discord-img]: https://img.shields.io/discord/629952586895851530?label=discord%20chat
[discord-url]: https://discord.gg/rTKhrqz
[heroku-img]: https://www.herokucdn.com/deploy/button.png
[heroku-url]: https://heroku.com/deploy?template=https://github.com/nightscout/cgm-remote-monitor
[update-img]: docs/update.png
[update-fork]: http://nightscout.github.io/pages/update-fork/
[original]: https://github.com/rnpenguin/cgm-remote-monitor


<!-- START doctoc generated TOC please keep comment here to allow auto update -->
<!-- DON'T EDIT THIS SECTION, INSTEAD RE-RUN doctoc TO UPDATE -->
**Table of Contents**

- [Install](#install)
  - [Supported configurations:](#supported-configurations)
  - [Recommended minimum browser versions for using Nightscout:](#recommended-minimum-browser-versions-for-using-nightscout)
  - [Windows installation software requirements:](#windows-installation-software-requirements)
  - [Installation notes for users with nginx or Apache reverse proxy for SSL/TLS offloading:](#installation-notes-for-users-with-nginx-or-apache-reverse-proxy-for-ssltls-offloading)
  - [Installation notes for Microsoft Azure, Windows:](#installation-notes-for-microsoft-azure-windows)
- [Development](#development)
- [Usage](#usage)
  - [Updating my version?](#updating-my-version)
  - [Configure my uploader to match](#configure-my-uploader-to-match)
  - [Nightscout API](#nightscout-api)
      - [Example Queries](#example-queries)
  - [Environment](#environment)
    - [Required](#required)
    - [Features](#features)
    - [Alarms](#alarms)
    - [Core](#core)
    - [Multitenant roles, beta](#multitenant-roles-nightscout-multitenant-beta)
    - [Sign-in through an identity provider, beta](#sign-in-through-an-identity-provider-oidc-beta)
    - [Predefined values for your browser settings (optional)](#predefined-values-for-your-browser-settings-optional)
    - [Predefined values for your server settings (optional)](#predefined-values-for-your-server-settings-optional)
    - [Views](#views)
    - [Plugins](#plugins)
      - [Default Plugins](#default-plugins)
        - [`delta` (BG Delta)](#delta-bg-delta)
        - [`direction` (BG Direction)](#direction-bg-direction)
        - [`upbat` (Uploader Battery)](#upbat-uploader-battery)
        - [`timeago` (Time Ago)](#timeago-time-ago)
        - [`devicestatus` (Device Status)](#devicestatus-device-status)
        - [`errorcodes` (CGM Error Codes)](#errorcodes-cgm-error-codes)
        - [`ar2` (AR2 Forecasting)](#ar2-ar2-forecasting)
        - [`simplealarms` (Simple BG Alarms)](#simplealarms-simple-bg-alarms)
        - [`profile` (Treatment Profile)](#profile-treatment-profile)
      - [Advanced Plugins:](#advanced-plugins)
        - [`careportal` (Careportal)](#careportal-careportal)
        - [`boluscalc` (Bolus Wizard)](#boluscalc-bolus-wizard)
        - [`food` (Custom Foods)](#food-custom-foods)
        - [`rawbg` (Raw BG)](#rawbg-raw-bg)
        - [`iob` (Insulin-on-Board)](#iob-insulin-on-board)
        - [`cob` (Carbs-on-Board)](#cob-carbs-on-board)
        - [`bwp` (Bolus Wizard Preview)](#bwp-bolus-wizard-preview)
        - [`cage` (Cannula Age)](#cage-cannula-age)
        - [`sage` (Sensor Age)](#sage-sensor-age)
        - [`iage` (Insulin Age)](#iage-insulin-age)
        - [`bage` (Battery Age)](#bage-battery-age)
        - [`treatmentnotify` (Treatment Notifications)](#treatmentnotify-treatment-notifications)
        - [`basal` (Basal Profile)](#basal-basal-profile)
        - [`bolus` (Bolus Rendering)](#bolus-bolus-rendering)
        - [`connect` (Nightscout Connect)](#connect-nightscout-connect)
        - [`bridge` (Share2Nightscout bridge)](#bridge-share2nightscout-bridge), _deprecated_
        - [`mmconnect` (MiniMed Connect bridge)](#mmconnect-minimed-connect-bridge), _deprecated_
        - [`pump` (Pump Monitoring)](#pump-pump-monitoring)
        - [`openaps` (OpenAPS)](#openaps-openaps)
        - [`loop` (Loop)](#loop-loop)
        - [`override` (Override Mode)](#override-override-mode)
        - [`xdripjs` (xDrip-js)](#xdripjs-xdrip-js)
        - [`alexa` (Amazon Alexa)](#alexa-amazon-alexa)
        - [`googlehome` (Google Home/DialogFLow)](#googlehome-google-homedialogflow) [broken]
        - [`speech` (Speech)](#speech-speech)
        - [`cors` (CORS)](#cors-cors)
      - [Extended Settings](#extended-settings)
      - [Pushover](#pushover)
      - [IFTTT Maker](#ifttt-maker)
    - [Treatment Profile](#treatment-profile)
  - [Setting environment variables](#setting-environment-variables)
    - [Vagrant install](#vagrant-install)
  - [More questions?](#more-questions)
    - [Browser testing suite provided by](#browser-testing-suite-provided-by)
  - [License](#license)

<!-- END doctoc generated TOC please keep comment here to allow auto update -->

# Install

## Supported configurations:

- [Nightscout Setup](https://nightscout.github.io/nightscout/new_user/) (recommended)

While you can install Nightscout on a virtual server or a Raspberry Pi, we do not recommend this unless you have at least some
experience hosting Node applications and development using the toolchain in use with Nightscout.

If you're a hosting provider and want to provide our users additional hosting options,
you're welcome to issue a documentation pull request with instructions on how to setup Nightscout on your system.

## Recommended minimum browser versions for using Nightscout:

Our [browserslist](https://github.com/browserslist/browserslist) policy is documented in `.browserlistrc`.   
We currently support approximately [91%](https://browsersl.ist/?q=%3E+0.25%25%2C+ios_saf+9.3%2C+ios_saf+10.3%2C+ios_saf+13.7%2C+ios_saf+14.8%2C+not+dead%2C+not+and_uc+12.12%2C+not+ie+11%0A) of all browsers globally used. These include:

- Android Chrome: 104 or later (`and_chr`)
- Google Chrome: 101 or later (`chrome`)
- Microsoft Edge: 103 or later (`edge`)
- Mozilla Firefox: 102 or later (`firefox`)
- Apple Safari on iOS: 15.5 or later (`ios_saf`)
- Opera Mini on Android: 63 or later (`op_mini`)
- Opera: 88 or later (`opera`)
- Apple Safari for macOS 10.15 Catalina or later: : 15.5 or later (`safari`)
- Samsung Internet on Android: 17.0 or later (`samsung`)
- Internet Explorer 11 : not supported

Older versions or other browsers might work, but are untested and unsupported. We'll try to to keep Nightscout compatible with older iPads (e.g. Safari on iOS 10.3.4), but note that those devices are not supported by Apple anymore and have known security issues. Debugging these old devices gets harder due to Apple not supporting debugging the old devices on Macs that have been updated. Some features may not work with devices/browsers on the older end of these requirements.



## Installation software requirements:

Upgrading from 15.0.9? Read the [v16 upgrade checklist](docs/upgrade-to-v16.md) before replacing the application or Compose file.

- [Node.js](http://nodejs.org/) Node 22.24.0+ within Node 22, 24.24.0+ within Node 24, or 26.15.0 and later (`^22.24.0 || ^24.24.0 || >=26.15.0`). These minimum versions include the [December 2026 security updates](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases). Node 24 LTS is recommended for new source installations. Nightscout refuses unsupported runtimes at startup, including Node 20, Node 25 and earlier unpatched releases. Future stable majors remain permitted by the range; prereleases are excluded. Keep your runtime patched. Use [Install instructions for Node](https://nodejs.org/en/download/package-manager/) or use `bin/setup.sh`.
- [MongoDB](https://www.mongodb.com/download-center?jmp=nav#community) 5.0 through 8.0: 5.0.32+ within the 5.0 series, 6.0.27+ within the 6.0 series, or MongoDB 7.0 or 8.0. CI tests the edges of that range, 5.0 and 8.0.
  MongoDB 4.4 and earlier are unsupported. MongoDB 5/6 are upstream end-of-life, so use 7.0 or 8.0 for new deployments. See the [MongoDB support and upgrade notice](docs/runtime-upgrade.md#mongodb-support-during-modernization) before upgrading an existing deployment.

As a non-root user clone this repo then install dependencies into the root of the project:

```bash
$ npm install
```

## Installation notes for users with nginx or Apache reverse proxy for SSL/TLS offloading:

- Your site redirects insecure connections to `https` by default. Reverse-proxy compatibility remains enabled by default. The proxy must sanitize forwarded headers and control access to the backend. Optional `TRUST_PROXY` settings provide direct-only, hop-count, trust-every-hop or explicit IP/CIDR trust; see the [proxy configuration guide](docs/proposals/trusted-proxy-migration.md).
- In case you use a proxy. Do not use an external network interfaces for hosting Nightscout. Make sure the unsecure port is not available from a remote network connection
- HTTP Strict Transport Security (HSTS) headers are enabled by default, use settings `SECURE_HSTS_HEADER` and `SECURE_HSTS_HEADER_*`
- See [Predefined values for your server settings](#predefined-values-for-your-server-settings-optional) for more details

### Protecting authentication credentials in URLs

GET parameters (`token` and `secret`) remain supported for existing clients and shared links. Use authentication headers for new API clients, and use a subject token with only the necessary permissions for shared links. Treat credential-bearing URLs as secrets: they can remain in browser history and copied links even over HTTPS.

Nightscout sends `Referrer-Policy: no-referrer` independently of CSP/HSTS settings and prevents caching of credential-bearing responses. Its default production error logger omits URL queries, fragments and userinfo, redacts request credentials repeated in error details, and excludes arbitrary error properties. CSP logging retains selected diagnostics without URL queries or script samples. Custom logging integrations must apply equivalent protections.

Configure your reverse proxy, CDN, hosting access logs, analytics and error monitoring separately: do not record query strings, `Referer`, `Authorization` or `api-secret` values for authenticated requests. These systems may record the original request before Nightscout can sanitize diagnostic output. Terminate TLS at the public endpoint and restrict access to the backend. Nightscout's response headers cannot remove credentials already captured by upstream logs or browser history.

## Installation notes for Microsoft Azure, Windows:

- If deploying the software to Microsoft Azure, you must set *WEBSITE_NODE_DEFAULT_VERSION* and *SCM_COMMAND_IDLE_TIMEOUT* in the app settings **before** you deploy the latest Nightscout or the site deployment will likely fail. Other hosting environments do not require this setting. Additionally, if using the Azure free hosting tier, the installation might fail due to resource constraints imposed by Azure on the free hosting. Please set the following settings to the environment in Azure:
```
WEBSITE_NODE_DEFAULT_VERSION=~24
SCM_COMMAND_IDLE_TIMEOUT=300
```
  `~24` asks Azure for the newest Node 24 it offers. The one-click template `azuredeploy.json` sets both, and its `WEBSITE_NODE_DEFAULT_VERSION` field (default `~24`) is the Node version the deployed site uses.
- Check the actual Node version in both the Azure build and application environments before upgrading: `~24` does not guarantee a particular patch, and both must provide at least Node 24.24.0. See the [runtime upgrade and deployment validation guide](docs/runtime-upgrade.md), including outstanding hosted-platform release checks.

- See [install MongoDB, Node.js, and Nightscouton a single Windows system](https://github.com/jaylagorio/Nightscout-on-Windows-Server). if you want to host your Nightscout outside of the cloud. Use a Windows version supported by your chosen Node LTS release. These external instructions may contain obsolete runtime versions.
- If you deploy to Windows and want to develop or test you need to install [Cygwin](https://www.cygwin.com/) (use [setup-x86_64.exe](https://www.cygwin.com/setup-x86_64.exe) and make sure to install `build-essential` package. Test your configuration by executing `make` and check if all tests are ok.

# Development

Want to help with development, or just see how Nightscout works? Great! See [CONTRIBUTING.md](CONTRIBUTING.md) for development-related documentation.

# Usage

The data being uploaded from the server to the client is from a MongoDB server such as [MongoDB Atlas](https://www.mongodb.com).

[autoconfigure]: https://nightscout.github.io/pages/configure/
[mongostring]: https://nightscout.github.io/pages/mongostring/

## Updating my version

The easiest way to update your version of cgm-remote-monitor to the latest version is to use the [update tool][update-fork]. A step-by-step update guide is available [here](https://nightscout.github.io/update/update/).
To downgrade to an older version, follow [this guide](https://nightscout.github.io/update/downgrade/).

## Configure my uploader to match

Use the [autoconfigure tool][autoconfigure] to sync an uploader to your config.

## Nightscout API

The Nightscout API enables direct access to your data without the need for Mongo access.
You can find CGM data in `/api/v1/entries`, Care Portal Treatments in `/api/v1/treatments`, and Treatment Profiles in `/api/v1/profile`.
The server status and settings are available from `/api/v1/status.json`.

API v1 applies a four-day window to database reads of entries and treatments when you omit a date filter.
Use `count` to change the number of results and an explicit date range to read older records.
Anyone with read access can request that history. The default `AUTH_DEFAULT_ROLES=readable` allows anonymous reads.
For a private site, set `AUTH_DEFAULT_ROLES=denied` and configure credentials on your uploaders and followers.

Once you've installed Nightscout, you can access API documentation by loading `/api-docs/` URL in your instance.

The `/api/v1/count/:storage/where` endpoint accepts `find` filters for counting records.
Custom aggregation `pipeline` parameters are rejected with HTTP 400; they are not part of the public count API.

Nightscout 16 screens regular expression filters by default. API v3 also limits `$re` to supported fields in each collection.
See [regular expression filters](docs/runtime-upgrade.md#regular-expression-filters) for supported fields, custom uploader fields and query limits.

#### Example Queries

(replace `http://localhost:1337` with your own URL)

  * 100's: `http://localhost:1337/api/v1/entries.json?find[sgv]=100`
  * Count of 100's in a month: `http://localhost:1337/api/v1/count/entries/where?find[dateString][$gte]=2016-09&find[dateString][$lte]=2016-10&find[sgv]=100`
  * BGs between 2 days: `http://localhost:1337/api/v1/entries/sgv.json?find[dateString][$gte]=2015-08-28&find[dateString][$lte]=2015-08-30`
  * Juice Box corrections in a year: `http://localhost:1337/api/v1/treatments.json?count=1000&find[carbs]=15&find[eventType]=Carb+Correction&find[created_at][$gte]=2015`
  * Boluses over 2U: `http://localhost:1337/api/v1/treatments.json?find[insulin][$gte]=2`

The API is Swagger enabled, so you can generate client code to make working with the API easy.
To learn more about the Nightscout API, visit https://YOUR-SITE.com/api-docs/ or review [swagger.yaml](lib/server/swagger.yaml).

## Environment

`VARIABLE` (default) - description

### Required

  * `MONGODB_URI` - The connection string for your Mongo database. Something like `mongodb://sally:sallypass@ds099999.mongolab.com:99999/nightscout`.
  * `API_SECRET` - A secret passphrase that must be at least 12 characters long. Alternatively, if `API_SECRET_FILE` is defined, the secret passphrase will be read from the specified file.
  * `DISPLAY_UNITS` (`mg/dl`) - Options are `mg/dl` or `mmol/L` (or just `mmol`).  Setting to `mmol/L` puts the entire server into `mmol/L` mode by default, no further settings needed.

### Features

  * `ENABLE` - Used to enable optional features, expects a space delimited list, such as: `careportal rawbg iob`, see [plugins](#plugins) below
  * `DISABLE` - Used to disable default features, expects a space delimited list, such as: `direction upbat`, see [plugins](#plugins) below
  * `BASE_URL` - Used for building links to your site's API, i.e. Pushover callbacks, usually the URL of your Nightscout site.
  * `JWT_SIGNING_KEY_FILE` (optional, single site) - Path to a read-only text file containing a stable session signing key. Generate 32 random bytes per site and store them as hex, separate from `API_SECRET`. Mount the same key on all replicas of that site and retain it for upgrades and rollbacks. Nightscout reads the file at startup and stops if it is unreadable or contains fewer than 32 bytes after trimming whitespace. Without this setting Nightscout uses its installation key, which can change between images. First adoption, rotation or rollback to an image using a different key requires fresh sign-in for existing sessions.
  * `AUTH_DEFAULT_ROLES` (`readable`) - **This is the setting that decides who can see or change your data without logging in.** It lists the roles given to anyone who opens your Nightscout site, or calls its API v1, without your `API_SECRET` or an access token. (API v3 is not affected: unless `API3_SECURITY_ENABLE` is turned off, it asks for a token on every request, see [API v3](#api-v3-optional).) The value is one or more role names separated by spaces, commas or colons, for example `denied` or `readable careportal`. Nightscout comes with these roles:
    * `readable` - may read everything (`*:*:read`). This is the default: anyone who has your site's address can view your data without a token.
    * `denied` - may do nothing. Setting `AUTH_DEFAULT_ROLES` to `denied` requires a token or your `API_SECRET` for every visit.
    * `status-only` - may read only the site's status (`api:status:read`). Using `status-only` will enable api-secret based login.
    * `careportal` - may only add treatments (`api:treatments:create`).
    * `devicestatus-upload` - may only add device status records (`api:devicestatus:create`).
    * `activity` - may only add activity records (`api:activity:create`).
    * `admin` - may do everything (`*`), including deleting data and managing tokens. Do not use it here: it would give anyone full control of your site.

    **`careportal`, `devicestatus-upload` and `activity` do nothing here unless `readable` is also in the list.** Nightscout refuses an API v1 request to add a treatment, device status or activity record from anyone who may not also read that kind of record. So `careportal` on its own, or `denied careportal`, does not let anyone add treatments without a token: the request is refused (`401`), and Nightscout does not warn about this when it starts. The combination that lets visitors add treatments without a token is `readable careportal`, and it also lets anyone read all of your data.

    Roles you create on the admin page can also be named here. A role you create there with the same name as one of the roles above replaces it.
  * `IMPORT_CONFIG` - Used to import settings and extended settings from a url such as a gist.  Structure of file should be something like: `{"settings": {"theme": "colors"}, "extendedSettings": {"upbat": {"enableAlerts": true}}}`
  * `TREATMENTS_AUTH` (`on`) - possible values `on` or `off`. Deprecated. Setting it to `off` (or `false`) is not a separate switch: when Nightscout starts it adds `careportal` to the end of the `AUTH_DEFAULT_ROLES` list. With the default `readable`, the list becomes `readable careportal`, so anyone can read your data and add treatments without a token. With `AUTH_DEFAULT_ROLES=denied`, it becomes `denied careportal`, which does not let anyone add treatments without a token (see `careportal` above).
  * `AUTHENTICATION_PROMPT_ON_LOAD` (`false`) - Set to `true` or `on` to make the Nightscout web page ask for your API secret or a token when it opens and has none saved. **It does not grant or refuse anything:** it does not change who can see or change your data, and on a site where `AUTH_DEFAULT_ROLES` lets visitors read, the data is still readable without logging in. To require a login, set `AUTH_DEFAULT_ROLES` to `denied`.
  * `UUID_HANDLING` (`true`) - Controls how UUID `_id` values are handled for treatments and entries. When `true` (default), if a client sends a UUID string as the `_id` field, it is extracted to the `identifier` field (for sync deduplication) and the server generates a proper ObjectId for `_id`. Queries by UUID (`GET`/`DELETE`) are also routed through the `identifier` field. When `false`, UUID `_id` values are silently stripped on write (no identifier is preserved) and UUID-based queries return empty results. This only affects the specific case where a UUID is sent as `_id` (e.g., Loop overrides, Trio CGM entries).
  * `API_V1_COUNT_LEADING_NUMBER` (`true`) - On API v1 reads, a `count` that is a whole number followed by `?` and other text, such as `1?token=...`, is read as that number, as 15.0.8 read it. OpenAPS (oref0) sends its latest-treatment lookup this way. The answer carries a `Deprecation: true` header and a `Warning`; the text after the `?` is never logged. Set to `false` to refuse it with `400 Bad count`, like any other malformed count. The default is temporarily `true` for compatibility and is expected to become `false` in a future release.
  * `API_V1_COUNT_ZERO_WINDOW` (`true`) - On API v1 reads, `count=0` with a `find` that bounds one date field from both sides (for example `find[created_at][$gte]=...&find[created_at][$lte]=...`) returns every record in that range, as 15.0.8 did; without such a range it returns the endpoint's default number of records. GluPredKit asks this way. The answer carries a `Deprecation: true` header and a `Warning`. Set to `false` to answer every read with `count=0` with an empty list. The default is temporarily `true` for compatibility and is expected to become `false` in a future release.
  * `V1_LOCALIZED_TIMESTAMP_DIGITS` (`true`) - Accepts the decimal digits of any script (for example Persian, Arabic-Indic, Bengali, Devanagari or Burmese) in the `created_at` timestamp on API v1 treatment and activity writes, for clients such as xDrip+ that use the phone's locale. The timestamp still requires an explicit offset, including `Z` for UTC, and is stored in canonical UTC form. A reply that used it carries a `Deprecation: true` header, and the server logs it once. Set to `false` to require ASCII digits. In multitenant deployments, the setting applies to every tenant. The default is temporarily `true` for compatibility with xDrip+ builds made before its fix and is expected to become `false` in a future release.
  * `WRITE_VALIDATION` (`off`) - Checks Temporary Target treatments written through API v1, API v3, the legacy socket and internal treatment storage against rules that hold for every app: the low and high targets are numbers above zero, the low target is not above the high one, `units` is `mg/dl` or `mmol` (other spellings of these two, such as `mmol/L`, are accepted), and each target is plausible for the units it is labelled with (a target labelled `mmol` above 30 is a mg/dL number, one labelled `mg/dl` below 20 is a mmol/L number). `off` checks nothing. `log` stores every record as before and writes a log line naming the rule a record breaks. `reject` refuses such a record with a 400 error that names the rule, and stores a known `units` value as `mmol` or `mg/dl`. In an API v1 batch, the other items are stored: the reply still has one object per item sent, in order, and a refused item's object has no `_id` and a `refused` member with the reason; a `Warning` header gives the count. A batch whose items are all refused gets the 400. API v3 also checks the effective duration derived from `endmills` and timestamps, so a cancellation cannot become an active target without valid targets; units-only PATCH requests use the stored event type when canonicalising units. `off` and `log` preserve existing stored units, and PATCH requests for unrelated fields still leave existing invalid records editable. It does not apply the target limits an app such as AndroidAPS or Trio sets for itself, and it does not change records already stored. Socket `dbAdd` uses the same per-item `refused` object (without `_id`): valid items are stored and refusals retain their input order. Unlike HTTP, the socket returns an array of refusal objects even when every item is refused, including a single-item request. In reject-mode treatment batches, a write that cannot be confirmed retains its slot without `_id`, with `failed: {status: 500, message: "Treatment write could not be confirmed"}`. A confirmed `_id` indicates success; otherwise the `refused` and `failed` members distinguish validation from an unconfirmed write. An unconfirmed write does not prove the record is absent: an acknowledgement can be lost after a write. Check or reconcile the record before retrying. Off/log modes, single-object uploads and non-treatment persistence-error replies retain their existing behavior; deduplication replies are unchanged. A refusal does not assert that an older matching record was deleted. Socket `dbUpdate`/`dbUpdateUnset` refuse invalid edits with the existing update-error reply. In reject mode, partial domain updates also revalidate concurrent changes before committing.
  * `WRITE_IDENTIFIER` (unset) - How a record's `identifier` is checked on every write path (API v1, API v3, the legacy socket and internal storage) and every collection. An identifier is any string of 1 to 256 characters, with no character restriction; in an API v3 URL path it is percent-encoded. A placeholder (`undefined`, `null`, `invalid`, `NaN` or `unknown`, in any case), an empty or whitespace-only string, a string over 256 characters, JSON `null`, or a value that is not a string is not an identifier. `lenient` treats such a value as absent: the record is not matched on it, it is stored without the field (API v3 computes an identifier, as for a record sent without one), and the server logs a warning naming the write path, the collection and the kind of value, never the value. `strict` refuses such a record instead: API v3 answers 400 (`Bad or missing identifier field`), and the socket's `dbAdd` answers with the same per-item `refused` object as `WRITE_VALIDATION`. On API v1 and internal storage `strict` is not enforced yet and acts as `lenient`. Unset (the default), API v3 refuses what 15.0.9's API v3 refused, and only that: an identifier that is a whitespace-only string or a number is answered 400 (`Bad or missing identifier field`); every other value that is not an identifier is treated as absent, as under `lenient`, and API v1, the socket and internal storage are `lenient`. Set `lenient` to accept a whitespace-only or numeric identifier on API v3 too (treated as absent). With any other value the server answers every page and upload with an error until the setting is corrected; the log and the error page name the setting and the values it takes. The same check decides which identifiers a socket `dbUpdate`, `dbUpdateUnset` or `dbRemove` without `_id` can be addressed by.
  * `WRITE_DELETED_EDIT` (`ignore`) - What an edit of a soft-deleted record (one deleted through API v3 `DELETE` or a socket `dbUpdate` with `isValid: false`) gets on API v1 `PUT` (treatments, profile, food, activity), the legacy socket's `dbUpdate` and `dbUpdateUnset`, and internal storage's `save`. Under either value the edit is not applied and the record stays deleted. `ignore` answers it as if it had been applied (API v1: 200 with the record as sent; the socket: `{ result: 'success' }`), so a client that retries every error does not retry it forever. `refuse` answers 410 (`record is deleted`) on API v1, and the socket answers with one object, `{ result: 'Refused', refused: { status: 410, ... } }`. API v3 `PUT` and `PATCH` of a deleted record answer 410 under either value. A re-send (a create) of a deleted record is not an edit: when it names the record by an identity (`identifier`, `_id`, `NSCLIENT_ID`, `syncIdentifier`, `id` or `uuid`) it is acknowledged with the stored record's `_id` and nothing is written; when it only shares a time key with it (for example a treatment's `created_at` and `eventType`, or an entry's `sysTime` and `type`) it is stored as a new record. Restoring a deleted record is not possible through these paths. With any other value the server answers every page and upload with an error until the setting is corrected; the log and the error page name the setting and the values it takes.
  * `WRITE_IDENTIFIER_INDEX` (`try`) - `try`, `require`, `off` or `drop`. A unique index on `identifier` in each data collection (entries, treatments, devicestatus, profile, food, activity, settings), so no two records of a collection carry one identifier. It covers every record whose `identifier` is a non-empty string, deleted records included; records without one are not affected. `try` builds the index when the server starts, on each collection where no stored records already share an identifier; where some do, the server logs how many identifiers are shared and by how many records (never the values), shows the same counts under `identifierIndex` on the status page (`/api/v1/status.json`), and runs that collection without the index; records whose stored `identifier` is not a string are counted the same way. `require` answers every page and upload with an error until every collection has the index. `off` builds nothing and drops nothing: an index already built stays and is still enforced, and the log and the status page say so for each collection. `drop` removes the index from each collection when the server starts, logging each collection it was removed from (or that there was nothing to drop), and then runs as `off`; start again with `try` to build it again. When two uploads of the same record arrive at once, the second is answered as a re-send of the first instead of failing. `node tools/identifier-duplicates.js report` lists the records that share an identifier, and `resolve --apply` resolves them (see `docs/architecture/write-intent.md`). With any other value the server answers every page and upload with an error until the setting is corrected; the log and the error page name the setting and the values it takes.
  * `WRITE_RESEND` (`replace`) - What happens when an app uploads a record again that the server already has, recognised by the same `identifier` (or another identity the app sends: `_id`, `NSCLIENT_ID`, `syncIdentifier`, `id` or `uuid`; on API v3 also the identifier computed from the device, date, event type and, for [meal uploads](docs/runtime-upgrade.md#meal-uploads-through-api-v3), the presence of insulin and carbs). Apps do this routinely, for example after a lost reply or when a dose is finalized, so this setting decides what the stored record ends up as. It applies to API v1, API v3 `POST`, the legacy socket's `dbAdd` and internal storage, for every collection. `replace` stores the new upload in place of the old one: a field the app leaves out is removed. This is what most apps expect, and how they show that a field was cleared. `merge-except-treatments` combines the new upload with the stored record: a field the app sends replaces the stored one, a field it leaves out is kept, and a nonnumeric field sent as `null` is removed (for a profile, the whole `store` is taken from the upload). Empty strings, `false` and `null` in numeric fields count as omitted. Treatments are never merged, under this value too: they are always replaced, because apps such as Loop end an override early by uploading it again without its `durationType`, and a merge would keep the override running. `acknowledge` stores nothing and answers with the stored record, so the first upload of a record always wins. `refuse` stores nothing and refuses the upload with status 409: in an API v1 batch the other items are stored, the refused item's object has no `_id` and a `refused` member, and a `Warning` header gives the count; API v3 answers 409; the socket answers with a per-item `refused` object. This setting covers re-uploads of records that are still stored; a re-upload of a deleted record is governed only by `WRITE_DELETED_RESEND` (so under `refuse` it is not refused: by default nothing is stored and the record stays deleted). No value changes who may do what: an app allowed to create profiles but not to change them still gets 401 for an upload that would change a stored profile, under every value. Use `acknowledge` or `refuse` only if every app writing to the site expects it: an app that sends a corrected dose as a re-upload will not see the correction stored, and some apps may retry a refused upload without end. Not affected by any value: edits (API v1 `PUT`, API v3 `PUT` and `PATCH`, the socket's `dbUpdate` and `dbUpdateUnset`), and API v1 and internal entries (glucose readings) matched by their time and type, which are merged as in 15.0.9. A record that only shares a time with a stored one is not a re-upload. With any other value the server answers every page and upload with an error until the setting is corrected; the log and the error page name the setting and the values it takes.
  * `WRITE_DELETED_RESEND` (`stay`) - What happens when an app uploads a record again, by the same identity as above, after it was deleted (through API v3 `DELETE` or a socket `dbUpdate` with `isValid: false`). `stay` keeps it deleted: nothing is stored and the reply names the deleted record, so a deleted treatment or reading does not come back on its own. `revive` brings the record back, written as `WRITE_RESEND` says, as 15.0.9 did on API v1 treatments and entries and on API v3; on the other paths, where 15.0.9 stored a second copy beside the deleted record, `revive` brings back the one record instead. A record brought back this way is counted again wherever the site counts it (for example insulin and carbohydrates on board), so choose `revive` only if an app relies on it. With `WRITE_RESEND=acknowledge` or `refuse` nothing is brought back. A record that only shares a time with a deleted one is stored as a new record under either value. With any other value the server answers every page and upload with an error until the setting is corrected; the log and the error page name the setting and the values it takes.
  * `API_V3_DATA_WARNINGS` (`false`) - Experimental, opt-in read diagnostics. Set `true` to add aggregate rule counts in `Nightscout-Data-Warnings` on API v3 read/search/history responses. No record identifiers or values are included. The header convention is not stable and remains separate from API v1's `Warning: 299` write-refusal signal pending agreement. Stored-data read guards and `npm run diagnose:data` work regardless of this setting.

  * `QUERY_REGEX_REFUSE_UNSAFE` (`true`) - Refuses search patterns that could take the database a long time, with HTTP 400. `false` or `off` turns the check off for the whole site; the 512-character and time limits still apply. See [regular expression filters](docs/runtime-upgrade.md#regular-expression-filters).
  * `MONGO_USER_REGEX_MAX_TIME_MS` (`5000`) - How long, in milliseconds, the database may spend on a search with a pattern a client wrote. After that the request answers HTTP 503.
  * `MONGO_USER_REGEX_MAX_CONCURRENT` (`2`) - How many searches with a pattern a client wrote may run at once in one Nightscout process. A further one is answered at once with HTTP 503 and `Retry-After: 1`, without waiting. Searches without a pattern are never limited.
  * `MONGO_SERVER_REGEX_MAX_TIME_MS` (`30000`) - The same limit for patterns Nightscout builds itself, for `/times` and `/slice`.
  * `API3_REGEX_EXTRA_FIELDS` (unset) - Extra text fields that API v3 pattern searches may use, as a comma-separated list such as `entries.vendor.model`. Grants no read access.

#### Data Rights

These are useful to help protect your rights to portability and
autonomy for your data:
  * `OBSCURED` - list, identical to `ENABLE`, a list of plugins to
    obscure.
  * `OBSCURE_DEVICE_PROVENANCE` - Required, a string visible to the [companies deciding to filter based on your data](https://help.sugarmate.io/en/articles/4673402-adding-a-nightscout-data-source).  For example, `my-data-rights`.

### Alarms

  These alarm settings affect all delivery methods (browser, Pushover, IFTTT, etc.). New browser views use these defaults. Users can change their local preferences in the settings UI.

  Snoozing a high glucose alarm leaves low alarms enabled, and snoozing a low leaves high alarms enabled. An urgent snooze also covers warnings in the same direction. A warning snooze allows escalation to urgent. This applies to the dashboard, the server and push notifications. The Bolus Wizard Preview automatic high snooze only covers highs. Treatment notifications retain their group-wide snooze.

  The v16 dashboard identifies the glucose direction when acknowledging an alarm. Older clients can still acknowledge the current alarm by level and group. If an older client's request arrives after a switch in direction at the same level, it can silence the new alarm. Reload dashboards after upgrading and update integrations to include `eventName` (`high` or `low`) from the alarm.

  The server limits a snooze to the longest option in the active alarm’s `ALARM_*_MINS` list. For example, the default urgent low limit is 45 minutes. A predictive alarm uses the level and type it reports, even if the corresponding display option is disabled. A longer local snooze can silence the current page while other devices continue to sound. Clients that omit the duration get 30 minutes or the configured maximum, whichever is shorter.

  * `ALARM_TYPES` (`simple` if any `BG_`* ENV's are set, otherwise `predict`) - currently 2 alarm types are supported, and can be used independently or combined.  The `simple` alarm type only compares the current BG to `BG_` thresholds above, the `predict` alarm type uses highly tuned formula that forecasts where the BG is going based on it's trend.  `predict` **DOES NOT** currently use any of the `BG_`* ENV's
  * `BG_HIGH` (`260`) - the high BG outside the target range that is considered urgent (interprets units based on DISPLAY_UNITS setting)
  * `BG_TARGET_TOP` (`180`) - the top of the target range, also used to draw the line on the chart (interprets units based on DISPLAY_UNITS setting)
  * `BG_TARGET_BOTTOM` (`80`) - the bottom of the target range, also used to draw the line on the chart (interprets units based on DISPLAY_UNITS setting)
  * `BG_LOW` (`55`) - the low BG outside the target range that is considered urgent (interprets units based on DISPLAY_UNITS setting)
  * On a `DISPLAY_UNITS=mmol` site each of the four `BG_` thresholds is read on its own: a value below 30 is taken as mmol/L and converted, and a value of 30 or more (including the defaults above, for any you leave unset) is taken as mg/dl. So you can set only some of them in mmol/L. The server log shows one line for each threshold it converts.
  * A `BG_` threshold that is not a number, is outside 40 to 600 mg/dL (2.3 to 29.9 when written in mmol/L; write a higher one in mg/dL) or is out of order can remove or weaken its alarm. Nightscout names it in one admin notice and one server log line when it starts. To switch an alarm off on purpose, use the `ALARM_` settings below.
  * `ALARM_URGENT_HIGH` (`on`) - possible values `on` or `off`
  * `ALARM_URGENT_HIGH_MINS` (`30 60 90 120`) - Number of minutes to snooze urgent high alarms, space separated for options in browser, first used for pushover
  * `ALARM_HIGH` (`on`) - possible values `on` or `off`
  * `ALARM_HIGH_MINS` (`30 60 90 120`) - Number of minutes to snooze high alarms, space separated for options in browser, first used for pushover
  * `ALARM_LOW` (`on`) - possible values `on` or `off`
  * `ALARM_LOW_MINS` (`15 30 45 60`) - Number of minutes to snooze low alarms, space separated for options in browser, first used for pushover
  * `ALARM_URGENT_LOW` (`on`) - possible values `on` or `off`
  * `ALARM_URGENT_LOW_MINS` (`15 30 45`) - Number of minutes to snooze urgent low alarms, space separated for options in browser, first used for pushover
  * `ALARM_URGENT_MINS` (`30 60 90 120`) - Number of minutes to snooze urgent alarms (that aren't tagged as high or low), space separated for options in browser, first used for pushover
  * `ALARM_WARN_MINS` (`30 60 90 120`) - Number of minutes to snooze warning alarms (that aren't tagged as high or low), space separated for options in browser, first used for pushover

### Core

  * `ENTRIES_COLLECTION` (`entries`) - The collection used to store CGM entries. The older name `MONGO_COLLECTION` is read when `ENTRIES_COLLECTION` is not set.
  * `MONGO_TREATMENTS_COLLECTION` (`treatments`) -The collection used to store treatments entered in the Care Portal, see the `ENABLE` env var above
  * `MONGO_DEVICESTATUS_COLLECTION`(`devicestatus`) - The collection used to store device status information such as uploader battery
  * `MONGO_PROFILE_COLLECTION`(`profile`) - The collection used to store your profiles
  * `MONGO_FOOD_COLLECTION`(`food`) - The collection used to store your food database
  * `MONGO_ACTIVITY_COLLECTION`(`activity`) - The collection used to store activity data
  * `MONGO_POOL_SIZE` (`5`) - MongoDB connection pool size. Adjust for your deployment needs.
  * `MONGO_MIN_POOL_SIZE` (`0`) - Minimum pool connections to keep open.
  * `MONGO_MAX_IDLE_TIME_MS` (`30000`) - Max idle time (ms) before closing a connection.
  * `PORT` (`1337`) - The port that the node.js application will listen on.
  * `NIGHTSCOUT_HOSTNAME` - The hostname or address that the node.js application will listen on. Leave unset to listen on all interfaces. Docker users can set this to `0.0.0.0` when Nightscout is reached through another container or reverse proxy. The older `HOSTNAME` setting is still accepted for compatibility, but should not be used for new installs because container platforms often set it automatically.
  * `SSL_KEY` - Path to your ssl key file, so that ssl(https) can be enabled directly in node.js. If using Let's Encrypt, make this variable the path to your privkey.pem file (private key).
  * `SSL_CERT` - Path to your ssl cert file, so that ssl(https) can be enabled directly in node.js. If using Let's Encrypt, make this variable the path to fullchain.pem file (cert + ca).
  * `SSL_CA` - Path to your ssl ca file, so that ssl(https) can be enabled directly in node.js. If using Let's Encrypt, make this variable the path to chain.pem file (chain).
  * `HEARTBEAT` (`60`)  - Number of seconds to wait in between database checks
  * `DEBUG_MINIFY` - Deprecated compatibility setting; it does not control webpack bundle minification. Use `NODE_ENV=development` for development bundles and hot updates. Production bundles are built during installation.
  * `DEBUG_LOGGING` (`false`) - Set to `true` to log routine server heartbeats, data reload summaries and Nightscout Connect diagnostics. Warnings, errors and startup messages remain visible with debugging off. With debugging off, a record that is saved, changed or refused is logged only as a short summary (which collection, which record, its event type); with debugging on, the log also contains the whole record. Those records are health data (glucose readings, insulin, carbs, notes), so anyone who can read your server logs can then read them. This is a server environment setting; restart Nightscout after changing it. On Heroku, add or edit it under **Settings → Config Vars**. Set it back to `false` or remove it as soon as troubleshooting is complete. It does not control Heroku router/access logs or every plugin's logging.
  * `UPLOAD_BODY_LIMIT` (`50mb`) sets the maximum size of each API v1 JSON request for entries, treatments, device status, profile and food. The default of 50 MiB accommodates larger Loop device status and profile batches. No setting is required. Use a byte count or a size such as `512kb` or `10mb`, up to `1gb`. Invalid values produce a startup warning and fall back to `50mb`. Restart after changing the setting.
    * Nightscout buffers each request before authorization. Allow for concurrent uploads when sizing memory. If an uploader gets HTTP 413, check both the batch size and any reverse proxy or hosting limits.
    * Activity JSON has a separate 50 MiB limit. This setting does not affect form submissions, callbacks or API v3.
  * `DE_NORMALIZE_DATES`(`true`) - The Nightscout REST API normalizes all entered dates to UTC zone. Some Nightscout clients have broken date deserialization logic and expect to received back dates in zoned formats. Setting this variable to `true` causes the REST API to serialize dates sent to Nightscout in zoned format back to zoned format when served to clients over REST.

### Hosted readiness checks

For a single-site deployment, run one Nightscout application process. Multiple viewers can connect to it.
Replicas of the same site are unsupported. Server-side snoozes are held in memory
and end when the process restarts. See the [upgrade checks](docs/upgrade-to-v16.md#check-hosted-readiness).

Point an HTTPS readiness probe at `GET /api/health`. No token is needed. A successful boot and a successful MongoDB ping return HTTP 200 with `{"status":"ok"}`. A boot error, missing storage or failed database check returns HTTP 503 with `{"status":"unhealthy"}`. The usual HTTP-to-HTTPS redirect still applies, so use the final URL and require 200.

Each listener shares concurrent checks and reuses the result for one second. The ping has a one-second timeout. This checks storage availability only. It does not verify recent glucose uploads or alarm delivery. Existing status endpoints and the CLI health check are unchanged.

### Multitenant roles (`nightscout multitenant`), beta

**These roles are beta in Nightscout 16.** They are included for preview and feedback, and are not yet recommended for sites people rely on for alarms: a multitenant site sends no Pushover, IFTTT Maker or Loop push notifications, and failed sign-ins are not slowed down. Settings, commands and behaviour may change in a later release. Back up the PostgreSQL database before every upgrade, because its migrations only go forward. Keep the admin and internal listeners on a network only the roles themselves can reach: they do not check who connects. An ordinary site does not use any of this.

A site runs `nightscout single` (what `npm start`, `node lib/server/server.js` and the Docker image run). `nightscout multitenant <role>[,<role>...]` names the distinct PostgreSQL/RLS multitenant deployment. The roles are `api`, `tenant-admin`, `admin`, `evaluator`, `realtime`, `vcpool`, `ui` and `socket-edge`. The Compose deployment, in [nightscout/nightscout-deploy](https://github.com/nightscout/nightscout-deploy), describes separate processes, role-scoped credentials, explicit bootstrap/migrations, private control sockets, the shipping web UI and a tenant-local restore demonstration. The [API preview contract](docs/architecture/multitenant-api-preview.md) describes the DATA interface. Each role is configured by [environment settings and mounted secret files](docs/multitenant-settings.md); a missing or refused setting exits 78. Startup does not fall back to single-tenant startup or MongoDB, migrate or provision. The fixed-cohort [startup and recovery contract](docs/tenant-operation-cohort.md#failure-recovery-and-shared-role-restart-boundary) covers tenant-local suspension and the remaining recovery limits. `admin` serves the platform operator plane on its own listener (`ADMIN_HOSTNAME`/`ADMIN_PORT`), including tenant provisioning; `vcpool` requires `NS_VCPOOL_API_URL` and `NS_VCPOOL_ALLOW_HOSTS`.

`nightscout admin provision` creates tenants in a registry-mode deployment. It is a client of the admin role's provisioning API ([operator REST API](docs/internal-service-api.md#operator-rest-api-admin-listener)) and holds no database or Vault credential. Give one tenant with `--id <uuid> --host <host> [--host ...] [--internal-host <host>] [--ref <label>]`, or many with `--seed <file.json|file.csv>`; seeds are sent in batches of at most 100 (`--batch N`). The listener is `--url http://<private address>:<port>` (default `http://$ADMIN_HOSTNAME:$ADMIN_PORT`) or `--socket <path>`. It prints one line per tenant (`<ref|-> <id> created|existing|refused [code]`) and is safe to re-run. With `--secrets-out <file>` (an absolute path, mode 0600) each newly created tenant's root secret is appended there as a JSON line and never printed. Exit status: 0 when every tenant is created or existing, 1 when any is refused, 64 for a usage or seed error, 69 when the admin listener is unavailable. Seed schema, one for both formats: `id` (required, lower-case UUID), `hosts` (JSON array; CSV column `hosts` separated by `;`), `internalHost` (CSV `internal_host`), `ref` (`^[A-Za-z0-9_.-]{1,64}$`). JSON is `{ "version": 1, "tenants": [...] }`; CSV has a header row naming `id` and only those columns, with no quoting. See [the tenant registry](docs/tenant-registry.md).

For contributors: `npm run headless-test-server` (`scripts/headless-test-server.js`) runs the single-tenant code the `api` role starts from: API v3 and the `/api/v2/authorization` endpoints, with `API_SECRET` and the rest of the environment as `single` reads them, and none of the web pages, the websocket, API v1/v2, alarms, plugins or in-memory data. It is for tests and development, not for running a site, and is not in the image. It listens on `API_PORT` and `API_HOSTNAME` (unset, `PORT` and `NIGHTSCOUT_HOSTNAME` or `HOSTNAME`), exits 78 for listener settings it cannot use, and `nightscout healthcheck --role api` checks it.

### Sign-in through an identity provider (`oidc`), beta

People can sign in through an OpenID Connect (OIDC) identity provider instead of using the API secret or a shared token. **This is beta in Nightscout 16**, included for preview and feedback. It is off unless `oidc` is in `ENABLE`, and the API secret and tokens keep working when it is on. If its settings are incomplete or wrong, the site does not start until they are fixed or `oidc` is removed. The settings (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_ORIGIN`, `OIDC_COOKIE_KEY`, a signing key, and the list of people) are in the [OIDC sign-in guide](docs/oidc-sign-in.md).

### Predefined values for your browser settings (optional)

  * `TIME_FORMAT` (`12`)- possible values `12` or `24`
  * `SHOW_SECONDS` (`off`) - Set to `on` to show seconds on the dashboard clock in either time format. Users can override this default with **Show Seconds** in their browser settings. Only the clock display updates every second; chart, plugin and alarm maintenance retain their existing cadence.
  * `DAY_START` (`7.0`) - time for start of day (0.0 - 24.0) for features using day time / night time options
  * `DAY_END` (`21.0`) - time for end of day (0.0 - 24.0) for features using day time / night time options
  * `NIGHT_MODE` (`off`) - possible values `on` or `off`
  * `SHOW_RAWBG` (`never`) - possible values `always`, `never` or `noise`
  * `CUSTOM_TITLE` (`Nightscout`) - Title for the main view
  * `THEME` (`immersive`) - `immersive` (the responsive page; every glucose reading coloured by its range), `reserved` (the same page with grey readings; colour appears only when attention is needed: an active alarm, a warning or urgent value or pill, a stale-data warning) or `2014` (the original Classic page, with grey readings and dots). Values from earlier releases still work: `default`, `colors` and `modern` select `immersive`; `colorblindfriendly` selects `immersive` with `PALETTE=blue-orange`; `classic` selects `2014`. Alarms are the same under every theme. See [Display settings](docs/modern-dashboard.md#display-settings).
  * `PALETTE` (`standard`) - `standard` (green, yellow, red), `blue-orange` (Okabe–Ito sky blue, orange, vermilion; easier to tell apart with red-green colour blindness), `high-contrast` (for low vision: light green, bright yellow, light red, each at least 7:1 against the dark background) or `teal-violet` (teal, violet, red; easier to tell apart with blue-yellow colour blindness). Applies under every theme and in reports. Urgent readings on the chart get a ring under every palette.
  * `READINGS` (`dots`) - how readings are drawn on the immersive and reserved pages: `dots`, `line` (a line through every reading) or `both`. The `2014` page always draws dots.
  * A display choice saved in a browser's Settings takes precedence over these server settings.
  * `ALARM_TIMEAGO_WARN` (`on`) - possible values `on` or `off`
  * `ALARM_TIMEAGO_WARN_MINS` (`15`) - minutes since the last reading to trigger a warning
  * `ALARM_TIMEAGO_URGENT` (`on`) - possible values `on` or `off`
  * `ALARM_TIMEAGO_URGENT_MINS` (`30`) - minutes since the last reading to trigger a urgent alarm
  * `SHOW_PLUGINS` - enabled plugins that should have their visualizations shown, defaults to all enabled
  * `SHOW_FORECAST` (`ar2`) - plugin forecasts that should be shown by default, supports space delimited values such as `"ar2 openaps"`
  * `LANGUAGE` (`en`) - language of Nightscout. If not available english is used
    * Currently supported language codes are: bg (Български), cs (Čeština), de (Deutsch), dk (Dansk), el (Ελληνικά), en (English), es (Español), fi (Suomi), fr (Français), he (עברית), hr (Hrvatski), hu (magyar), it (Italiano), ko (한국어), lt (Lietuvių), nb (Norsk (Bokmål)), nl (Nederlands), pl (Polski), pt (Português (Brasil)), ro (Română), ru (Русский), sk (Slovenčina), sv (Svenska), tr (Turkish), zh_cn (中文（简体)), zh_tw (中文（繁體))
  * `SCALE_Y` (`log`) - The type of scaling used for the Y axis of the charts system wide.
    * The default `log` (logarithmic) option will let you see more detail towards the lower range, while still showing the full CGM range.
    * The `linear` option has equidistant tick marks; the range used is dynamic so that space at the top of chart isn't wasted.
    * The `log-dynamic` is similar to the default `log` options, but uses the same dynamic range and the `linear` scale.
  * `EDIT_MODE` (`on`) - possible values `on` or `off`. Enables the icon allowing for editing of treatments in the main view.

### Predefined values for your server settings (optional)
  * `STATUS_REQUEST_LIMIT` (`600`) sets the maximum number of API v1 status requests per minute per client address (IPv6 /56). All status formats and failed requests count. The server returns HTTP 429 with `Retry-After` in seconds when the limit is reached. If several clients share an address, allow for simultaneous dashboard reloads and monitoring checks. Verify `TRUST_PROXY` first. Use a positive whole number and restart after changing it. This limit does not apply to uploads or live updates.
  * `SOCKET_ALLOWED_ORIGINS` (empty) - Additional websites allowed to open live Socket.IO connections. The Nightscout dashboard works on its own origin by default. To trust another browser app, list its exact HTTP or HTTPS origin, including any non-default port, for example `https://viewer.example.org,https://reports.example.org:8443`. Omit paths and trailing slashes. Wildcards are invalid. See the [upgrade guide](docs/runtime-upgrade.md#live-browser-connections).
  * `TRUST_PROXY` (empty) - Empty preserves reverse-proxy compatibility without listing proxy addresses. Set `false` to ignore all forwarded metadata, a whole number of proxy hops (for example `1`) to trust that many proxies, `true` to trust every hop, or comma-separated trusted proxy IP addresses/CIDRs for restricted trust. When empty, Nightscout warns that forwarded addresses are unverified. Repeated sign-in failures can briefly delay other sign-ins through the same proxy (up to 250 ms per attempt). Configure proxy trust for reliable per-client delays. Behind a TLS-terminating proxy, `false` causes an https redirect loop; remove the setting to undo any value. See the [proxy configuration guide](docs/proposals/trusted-proxy-migration.md) for which value fits which deployment, the security boundary and client-header rules.
    `private` (may be listed with addresses) trusts proxies on addresses the internet does not route to (loopback; private networks IPv4 10/8, 172.16/12, 192.168/16 and IPv6 fc00::/7; link-local 169.254/16 and fe80::/10; carrier-grade NAT 100.64/10) without counting hops. Every host on those networks can then act as a proxy, and a proxy that connects from a public address is not trusted: every client then shares its address. With the setting empty, Nightscout logs once when an address it resolved differs from what `private` would resolve.
  * `TRUST_PROXY_CLIENT_HEADER` (empty) - The name of one header your platform sets to the client's address on every request, replacing any copy the client sent. It is read only when the request comes from a proxy `TRUST_PROXY` trusts, and only when it holds a single valid address; otherwise the normal `TRUST_PROXY` resolution applies. Setting it with `TRUST_PROXY` empty means `TRUST_PROXY=private`. With `TRUST_PROXY=false`, or a value that is not one header name, it is ignored and Nightscout logs a warning. Use it only after checking that a client-supplied copy of the header is replaced.
  * `INSECURE_USE_HTTP` (`false`) - Redirect unsafe http traffic to https. Possible values `false`, or `true`. Your site redirects to `https` by default. If you don't want that from Nightscout, but want to implement that with a Nginx or Apache proxy, set `INSECURE_USE_HTTP` to `true`. Note: This will allow (unsafe) http traffic to your Nightscout instance and is not recommended.
  * `SECURE_HSTS_HEADER` (`true`) - Add HTTP Strict Transport Security (HSTS) header. Possible values `false`, or `true`.
  * `SECURE_HSTS_HEADER_INCLUDESUBDOMAINS` (`false`) - includeSubdomains options for HSTS. Possible values `false`, or `true`. Note the spelling: `INCLUDESUBDOMAINS` is one word. `SECURE_HSTS_HEADER_INCLUDE_SUBDOMAINS`, with an underscore between `INCLUDE` and `SUBDOMAINS`, is not the name Nightscout uses for this header; setting it has no effect.
  * `SECURE_HSTS_HEADER_PRELOAD` (`false`) - ask for preload in browsers for HSTS. Possible values `false`, or `true`.
  * `SECURE_CSP` (`false`) - Add Content Security Policy headers. Possible values `false`, or `true`.
  * `SECURE_CSP_REPORT_ONLY` (`false`) - If set to `true` allows to experiment with policies by monitoring (but not enforcing) their effects. Possible values `false`, or `true`.
  * `ALLOW_UNRESTRICTED_FRAME_EMBEDDING` (`true`) - Allow other origins to embed this Nightscout site in an iframe. The default `true` preserves compatibility with existing dashboards and split-view installations, but allows clickjacking attacks against users who are already authorized in the embedded browser. Set this to `false` to send `X-Frame-Options: SAMEORIGIN` and an enforced CSP `frame-ancestors 'self'` policy. The default is temporarily `true` for compatibility and is expected to become `false` in a future release. Existing cross-origin embedding installations can set it explicitly to `true` to preserve their intended behavior when that default changes.

### API v3 (optional)

  These settings control API v3 (`/api/v3`). API v3 reads them straight from the environment when Nightscout starts, so they do not appear in Nightscout's settings list or in `/api/v1/status`; restart Nightscout after changing one. Each name is looked up in four spellings, and the first one that is set and not empty is used: `CUSTOMCONNSTR_<NAME>`, `CUSTOMCONNSTR_<name>` (the name in lowercase), `<NAME>`, and `<name>` in lowercase. For example, `API3_MAX_LIMIT` is also read as `CUSTOMCONNSTR_API3_MAX_LIMIT`, `CUSTOMCONNSTR_api3_max_limit` and `api3_max_limit`. For the on/off settings below, `true` or `on` turns the setting on and `false` or `off` turns it off, in any mix of upper and lower case; any other value leaves the setting on.

  * `API3_SECURITY_ENABLE` (`true`) - Every API v3 request must carry a valid access token, and is allowed only what that token's roles allow (see [API v3 security](lib/api3/doc/security.md)). Only `false` or `off` turns this off. **Do not turn it off on a site that holds real data:** with it off, every API v3 request is given full access without any token, so anyone who can reach your site can read, change and delete every record through API v3. It exists for development and testing.
  * `API3_MAX_LIMIT` (`1000`) - The number of records an API v3 search or history request returns when the client does not ask for a number, and the most a client may ask for; a request for more is refused with `400`. Use a whole number above zero. A value that is not a number, or `0`, is replaced by `1000`.
  * `API3_SETTINGS_STRICT_READ_ENABLED` (`true`) - By default, reading a saved app settings document by identifier requires `api:settings:admin`. Ordinary readers without this permission receive HTTP 404 so follower apps can continue without settings. Setting this option to `false` or `off` and restarting restores the previous site-wide rule for individual documents, allowing anyone with `api:settings:read` to read any settings record whose identifier they know. Listing settings, reading history and receiving settings over the storage socket always require `api:settings:admin`. See [upgrading followers and API clients](docs/runtime-upgrade.md#api-v3-settings-and-followers) before changing roles.
  * `API3_DEDUP_FALLBACK_ENABLED` (`true`) - When a record is created through API v3, Nightscout first looks for a stored record with the same `identifier` and updates that record instead of adding a duplicate. With this on, it also treats the new record as a duplicate of a stored record that has no `identifier` and the same values in these fields: `created_at` and `device` (devicestatus), `date` and `type` (entries), `created_at` (food and profile), `created_at` and `eventType` (treatments). For `Meal Bolus`, the same components must be present, with zero treated as absent. Records written by API v1 clients usually have no `identifier`, so this is what stops an API v3 upload from repeating them. The settings collection has no such fields and is not affected.
  * `API3_CREATED_AT_FALLBACK_ENABLED` (`true`) - When a record is created or replaced through API v3, its time is read from `date` or, if `date` is missing or not a valid time, from `created_at`, and `created_at` is written next to `date` as an ISO 8601 time, so that clients which read `created_at` keep working. When off, only `date` is read, and `created_at` is removed from the record being written.
  * `API3_AUTOPRUNE_DEVICESTATUS`, `API3_AUTOPRUNE_ENTRIES`, `API3_AUTOPRUNE_FOOD`, `API3_AUTOPRUNE_PROFILE`, `API3_AUTOPRUNE_SETTINGS`, `API3_AUTOPRUNE_TREATMENTS` (not set: nothing is deleted) - **Permanently deletes** older records from that one collection. The value is a number of days, for example `90`. It takes effect only when the value is a number above zero; it is off unless you set it.
    * **What is deleted:** every record in that collection where *any one* of `srvCreated`, `created_at` or `date` is older than that many days, however the record was uploaded (API v1 or API v3). `entries` is your CGM glucose history; `treatments` holds insulin, carbohydrate and other care entries; `devicestatus` holds pump, uploader and closed-loop status. The age test does not know whether a record is still in use: with `API3_AUTOPRUNE_PROFILE`, a profile created longer ago than that many days is deleted even if it is the profile Nightscout is using now, and the same applies to `food` and `settings`.
    * **Deleted records cannot be recovered** from Nightscout. Make your own backup of the database first if you may need the history later.
    * **When it runs:** there is no timer. It runs after an API v3 create, update, patch or delete in that same collection succeeds, and then at most once an hour for that collection; the first such request after Nightscout starts triggers it at once. Uploads through API v1 do not trigger it, so on a site that receives no API v3 writes for a collection, nothing in that collection is deleted.
    * Nightscout does not wait for the deletion to finish, and does not log how many records were deleted.
  * `CI` (not set) - When set to any value, API v3 also serves `/api/v3/test`, a route used by the test suite that checks a token for `api:entries:read` permission. It is also served when `NODE_ENV` is `development` or `test`, and Express treats an unset `NODE_ENV` as `development`. Only this exact upper-case name is read.

  The API v3 `settings` collection is storage for apps, for example an app keeping a copy of its own configuration. Nightscout's own pages do not show it. Unlike the other five API v3 collections (`devicestatus`, `entries`, `food`, `profile` and `treatments`), whose text has unsafe HTML removed when it is written, a `settings` record is stored exactly as it was sent. An app that shows `settings` values on a web page or in a web view must treat them as untrusted and escape them itself.

### Views

  Nightscout allows to create custom, simplified views using a predefined set of elements. This option is available under `[+]` link in the main menu.
  
  List of available items:
  * `SGV` - Sensor Glucose Value
  * `SGV age` - time since the last SGV read
  * `SGV delta` - change of SGV in the last 5 minutes
  * `Trend arrow` - icon of the SG trend
  * `Time` - current time
  * `Line break` - invisible item that will move following items to the next line (by default all are showing on the same level)
  
  All visible items have `Size` property which allows to customize the view even more. Also, all items may appear multiple times on the view.
  
  Apart from adding items, it is possible to customize other aspects of the views, like selecting `Color` or `Black` background. The first one will indicate current BG threshold (green = in range; blue = below range; yellow = above range; red = urgent below/above).
  `Show SGV age` option will make `SGV age` item appear `Always` or only if the predefined threshold is reached: `Only after threshold`. Breaching `SGV age threshold` will also make `Color` background turn grey and strike through `SGV`.
  `Clock view configurator` will generate an URL (available under `Open my clock view!` link) that could be bookmarked.
  
  There are a few default views available from the main menu: 
  * `Clock` - Shows current BG, trend arrow, and time of day. Grey text on a black background.
  * `Color` - Shows current BG and trend arrow. White text on a color background.
  * `Simple` - Shows current BG. Grey text on a black background.

  If you launch one of these views in a fullscreen view in iOS, you can use a left-to-right swipe gesture to exit the view.

### Split View

  Some users will need easy access to multiple Nightscout views at the same time. We have a special view for this case, accessed on /split path on your Nightscout URL. The view supports any number of sites between 1 to 8 way split, where the content for the screen can be loaded from multiple Nightscout instances. Note you still need to host separate instances for each Nightscout being monitored including the one that hosts the split view page - these variables only add the ability to load multiple views into one browser page. To set the URLs from which the content is loaded, set:
  * `FRAME_URL_1` - URL where content is loaded, for the first view (increment the number up to 8 to get more views)
  * `FRAME_NAME_1` - Name for the first split view portion of the screen (increment the number to name more views)

  When `SECURE_CSP=true`, the valid HTTP(S) origins configured in `FRAME_URL_1` through `FRAME_URL_8` are allowed by the CSP `frame-src` directive so the split page can load them. `FRAME_URL_n` controls what the split page may embed; it does not grant another site permission to embed this Nightscout instance. That inbound permission is controlled independently on each instance by `ALLOW_UNRESTRICTED_FRAME_EMBEDDING`. Setting it to `false` on the split-view host does not prevent that host from loading its configured frames, but a cross-origin Nightscout instance displayed inside the split view must allow cross-origin embedding.

### Plugins

  Plugins are used extend the way information is displayed, how notifications are sent, alarms are triggered, and more.

  The built-in/example plugins that are available by default are listed below.  The plugins may still need to be enabled by adding to the `ENABLE` environment variable.

#### Default Plugins

  These can be disabled by adding them to the `DISABLE` variable, for example `DISABLE="direction upbat"`

##### `delta` (BG Delta)
  Calculates and displays the change between the last 2 BG values.

##### `direction` (BG Direction)
  Displays the trend direction.

##### `upbat` (Uploader Battery)
  Displays the most recent battery status from the uploader phone. . Use these [extended setting](#extended-settings) to adjust behavior:
  * `UPBAT_ENABLE_ALERTS` (`false`) - Set to `true` to enable uploader battery alarms via Pushover and IFTTT.
  * `UPBAT_WARN` (`30`) - Minimum battery percent to trigger warning.
  * `UPBAT_URGENT` (`20`) - Minimum battery percent to trigger urgent alarm.

##### `timeago` (Time Ago)
  Displays the time since last CGM entry. Use these [extended setting](#extended-settings) to adjust behavior:
  * `TIMEAGO_ENABLE_ALERTS` (`false`) - Set to `true` to enable stale data alarms via Pushover and IFTTT.
  * `ALARM_TIMEAGO_WARN` (`on`) - possible values `on` or `off`
  * `ALARM_TIMEAGO_WARN_MINS` (`15`) - minutes since the last reading to trigger a warning
  * `ALARM_TIMEAGO_URGENT` (`on`) - possible values `on` or `off`
  * `ALARM_TIMEAGO_URGENT_MINS` (`30`) - minutes since the last reading to trigger a urgent alarm

##### `devicestatus` (Device Status)
  Used by `upbat` and other plugins to display device status info.  Supports the `DEVICESTATUS_ADVANCED="true"` [extended setting](#extended-settings) to send all device statuses to the client for retrospective use and to support other plugins.

##### `errorcodes` (CGM Error Codes)
  Generates alarms for CGM codes `9` (hourglass) and `10` (???).
  * Use [extended settings](#extended-settings) to adjust what errorcodes trigger notifications and alarms:
    * `ERRORCODES_INFO` (`1 2 3 4 5 6 7 8`) - By default the needs calibration (blood drop) and other codes below 9 generate an info level notification, set to a space separate list of number or `off` to disable
    * `ERRORCODES_WARN` (`off`) - By default there are no warning configured, set to a space separate list of numbers or `off` to disable
    * `ERRORCODES_URGENT` (`9 10`) - By default the hourglass and ??? generate an urgent alarm, set to a space separate list of numbers or `off` to disable

##### `ar2` (AR2 Forecasting)
  Generates alarms based on forecasted values. See [Forecasting using AR2 algorithm](https://github.com/nightscout/nightscout.github.io/wiki/Forecasting)
  * Enabled by default if no thresholds are set **OR** `ALARM_TYPES` includes `predict`.
  * Use [extended settings](#extended-settings) to adjust AR2 behavior:
    * `AR2_CONE_FACTOR` (`2`) - to adjust size of cone, use `0` for a single line.

##### `simplealarms` (Simple BG Alarms)
  Uses `BG_HIGH`, `BG_TARGET_TOP`, `BG_TARGET_BOTTOM`, `BG_LOW` thresholds to generate alarms.
  * Enabled by default if 1 of these thresholds is set **OR** `ALARM_TYPES` includes `simple`.

##### `profile` (Treatment Profile)
  Add link to Profile Editor and allow to enter treatment profile settings. Also uses the extended setting:
  * `PROFILE_HISTORY` (`off`) - possible values `on` or `off`. Enable/disable NS ability to keep history of your profiles (still experimental)
  * `PROFILE_MULTIPLE` (`off`) - possible values `on` or `off`. Enable/disable NS ability to handle and switch between multiple treatment profiles

#### Advanced Plugins:

##### `careportal` (Careportal)
  An optional form to enter treatments.

##### `boluscalc` (Bolus Wizard)

##### `food` (Custom Foods)
  An option plugin to enable adding foods from database in Bolus Wizard and enable .

##### `rawbg` (Raw BG)
  Calculates BG using sensor and calibration records from and displays an alternate BG values and noise levels. Defaults that can be adjusted with [extended setting](#extended-settings)
  * `DISPLAY` (`unsmoothed`) - Allows the user to control which algorithm is used to calculate the displayed raw BG values using the most recent calibration record.
    * `unfiltered` - Raw BG is calculated by applying the calibration to the glucose record's unfiltered value.
    * `filtered` - Raw BG is calculated by applying the calibration to the glucose record's filtered value. The glucose record's filtered values are generally produced by the CGM by a running average of the unfiltered values to produce a smoothed value when the sensor noise is high.
    * `unsmoothed` - Raw BG is calculated by first finding the ratio of the calculated filtered value (the same value calculated by the `filtered` setting) to the reported glucose value. The displayed raw BG value is calculated by dividing the calculated unfiltered value (the same value calculated by the `unfiltered` setting) by the ratio.  The effect is to exagerate changes in trend direction so the trend changes are more noticeable to the user. This is the legacy raw BG calculation algorithm.

##### `iob` (Insulin-on-Board)
  In **Settings**, **Show OpenAPS insulin activity** adds controller-reported activity in U/min. Treatment estimates do not supply this field.

  Adds the IOB pill visualization in the client and calculates values that used by other plugins.  Uses treatments with insulin doses and the `dia` and `sens` fields from the [treatment profile](#treatment-profile).

##### `cob` (Carbs-on-Board)
  Adds the COB pill visualization in the client and calculates values that used by other plugins.  Shows the carbs-on-board reported by the uploading system (Loop's `loop.cob`, or `openaps.suggested`/`openaps.enacted` for OpenAPS, AndroidAPS and Trio) when the most recent device status is less than 10 minutes old; the pill tooltip names the source and device. Otherwise it derives COB from treatments with carb doses and the `carbs_hr`, `carbratio`, and `sens` fields from the [treatment profile](#treatment-profile), which are not needed for the device-reported value.

##### `bwp` (Bolus Wizard Preview)
  This plugin in intended for the purpose of automatically snoozing alarms when the CGM indicates high blood sugar but there is also insulin on board (IOB) and secondly, alerting to user that it might be beneficial to measure the blood sugar using a glucometer and dosing insulin as calculated by the pump or instructed by trained medicare professionals. ***The values provided by the plugin are provided as a reference based on CGM data and insulin sensitivity you have configured, and are not intended to be used as a reference for bolus calculation.*** The plugin calculates the bolus amount when above your target, generates alarms when you should consider checking and bolusing, and snoozes alarms when there is enough IOB to cover a high BG. Uses the results of the `iob` plugin and `sens`, `target_high`, and `target_low` fields from the [treatment profile](#treatment-profile). Defaults that can be adjusted with [extended setting](#extended-settings)
  * `BWP_WARN` (`0.50`) - If `BWP` is > `BWP_WARN` a warning alarm will be triggered.
  * `BWP_URGENT` (`1.00`) - If `BWP` is > `BWP_URGENT` an urgent alarm will be triggered.
  * `BWP_SNOOZE_MINS` (`10`) - minutes to snooze when there is enough IOB to cover a high BG.
  * `BWP_SNOOZE` - (`0.10`) If BG is higher then the `target_high` and `BWP` < `BWP_SNOOZE` alarms will be snoozed for `BWP_SNOOZE_MINS`.

##### `cage` (Cannula Age)
  Calculates the number of hours since the last `Site Change` treatment that was recorded.
  * `CAGE_ENABLE_ALERTS` (`false`) - Set to `true` to enable notifications to remind you of upcoming cannula change.
  * `CAGE_INFO` (`44`) - If time since last `Site Change` matches `CAGE_INFO`, user will be warned of upcoming cannula change
  * `CAGE_WARN` (`48`) - If time since last `Site Change` matches `CAGE_WARN`, user will be alarmed to to change the cannula
  * `CAGE_URGENT` (`72`) - If time since last `Site Change` matches `CAGE_URGENT`, user will be issued a persistent warning of overdue change.
  * `CAGE_DISPLAY` (`hours`) - Possible values are 'hours' or 'days'. If 'days' is selected and age of canula is greater than 24h number is displayed in days and hours

#####  `sage` (Sensor Age)
  Calculates the number of days and hours since the last `Sensor Start` and `Sensor Change` treatment that was recorded.
  * `SAGE_ENABLE_ALERTS` (`false`) - Set to `true` to enable notifications to remind you of upcoming sensor change.
  * `SAGE_INFO` (`144`) - If time since last sensor event matches `SAGE_INFO`, user will be warned of upcoming sensor change
  * `SAGE_WARN` (`164`) - If time since last sensor event matches `SAGE_WARN`, user will be alarmed to to change/restart the sensor
  * `SAGE_URGENT` (`166`) - If time since last sensor event matches `SAGE_URGENT`, user will be issued a persistent warning of overdue change.

##### `iage` (Insulin Age)
  Calculates the number of days and hours since the last `Insulin Change` treatment that was recorded.
  * `IAGE_ENABLE_ALERTS` (`false`) - Set to `true` to enable notifications to remind you of upcoming insulin reservoir change.
  * `IAGE_INFO` (`44`) - If time since last `Insulin Change` matches `IAGE_INFO`, user will be warned of upcoming insulin reservoir change
  * `IAGE_WARN` (`48`) - If time since last `Insulin Change` matches `IAGE_WARN`, user will be alarmed to to change the insulin reservoir
  * `IAGE_URGENT` (`72`) - Marks the insulin age as urgent at and beyond this many hours since the last `Insulin Change`. With `IAGE_ENABLE_ALERTS` enabled, an urgent notification is requested during the first 20 minutes of the threshold hour (through minute 20). Starting or upgrading Nightscout after that window does not issue a catch-up notification; the urgent indicator remains until the insulin age resets.

##### `bage` (Battery Age)
  Calculates the number of days and hours since the last `Pump Battery Change` treatment that was recorded.
  * `BAGE_ENABLE_ALERTS` (`false`) - Set to `true` to enable notifications to remind you of upcoming pump battery change.
  * `BAGE_DISPLAY` (`days`) - Set to `hours` to display time since last `Pump Battery Change` in hours only.
  * `BAGE_INFO` (`312`) - If time since last `Pump Battery Change` matches `BAGE_INFO` hours, user will be warned of upcoming pump battery change (default of 312 hours is 13 days).
  * `BAGE_WARN` (`336`) - If time since last `Pump Battery Change` matches `BAGE_WARN` hours, user will be alarmed to to change the pump battery (default of 336 hours is 14 days).
  * `BAGE_URGENT` (`360`) - If time since last `Pump Battery Change` matches `BAGE_URGENT` hours, user will be issued a persistent warning of overdue change (default of 360 hours is 15 days).

##### `treatmentnotify` (Treatment Notifications)
  Generates notifications when a treatment has been entered and snoozes alarms minutes after a treatment.
  * `TREATMENTNOTIFY_SNOOZE_MINS` (`10`) - Number of minutes to snooze notifications after a treatment is entered
  * `TREATMENTNOTIFY_INCLUDE_BOLUSES_OVER` (`0`) - U value over which the bolus will trigger a notification and snooze alarms

##### `basal` (Basal Profile)
  Adds the Basal pill visualization to display the basal rate for the current time.  Also enables the `bwp` plugin to calculate correction temp basal suggestions.  Uses the `basal` field from the [treatment profile](#treatment-profile). Also uses the extended setting:
  * In **Settings**, enable **Show scheduled rate beside temporary basal** to add the profile rate in parentheses while a temporary basal is active.
  * `BASAL_RENDER` (`none`) - Possible values are `none`, `default`, or `icicle` (inverted)

##### `bolus` (Bolus Rendering)
  Settings to configure Bolus rendering
  * `BOLUS_RENDER_OVER` (`0`) - U value over which the bolus labels use the format defined in `BOLUS_RENDER_FORMAT`. This value can be an integer or a float, e.g. 0.3, 1.5, 2, etc.
  * `BOLUS_RENDER_FORMAT` (`default`) - Possible values are `hidden`, `default` (with leading zero and U), `concise` (with U, without leading zero), and `minimal` (without leading zero and U).
  * `BOLUS_RENDER_FORMAT_SMALL` (`default`) - Possible values are `hidden`, `default` (with leading zero and U), `concise` (with U, without leading zero), and `minimal` (without leading zero and U).
  
##### `connect` (Nightscout Connect)

Connect common diabetes cloud resources to Nightscout.
Include the keyword `connect` in the `ENABLE` list.
Nightscout connection uses extended settings using the environment variable prefix `CONNECT_`.
  * `CONNECT_SOURCE` - The name for the source of one of the supported inputs.  one of `nightscout`, `dexcomshare`, etc...
  * `CONNECT_DEBUG` (inherits `DEBUG_LOGGING`, which defaults to `false`) - Set to `true` for connector-only debugging, or `false` to keep the connector quiet while server debugging is enabled. Diagnostic output uses operation summaries, without dumping credentials, sessions or patient records. Warnings and failures remain visible. Restart Nightscout after changing this setting.
  * `CONNECT_SOURCE_COLLECTIONS` - For Nightscout source sync, a comma-separated list of collections. Default: `entries,treatments,devicestatus,profiles`.
  * `CONNECT_SOURCE_MAX_COUNT` - For Nightscout source sync, maximum records per collection request. Default: `1000`.
###### Nightscout

> Work in progress

To sync from another Nightscout site, include `CONNECT_SOURCE_ENDPOINT` and
`CONNECT_SOURCE_API_SECRET`. 
* `CONNECT_SOURCE=nightscout`
* `CONNECT_SOURCE_ENDPOINT=<URL>`
* `CONNECT_SOURCE_API_SECRET=<OPTIONAL_API_SECRET>`

The `CONNECT_SOURCE_ENDPOINT` must be a fully qualified URL and may contain a
`?token=<subject>` query string to specify an accessToken.
The `CONNECT_SOURCE_API_SECRET`, if provided, will be used to create a token
called `nightscout-connect-reader`.  This information or the token provided in
the query will be used to read information from Nightscout and is optional if
the site is readable by default.

Select this driver by setting `CONNECT_SOURCE` equal to `nightscout`.

The Nightscout source copies entries, treatments, devicestatus, and profiles by
default. Set `CONNECT_SOURCE_COLLECTIONS` to a comma-separated subset if you
only want specific collections.



###### Dexcom Share
To synchronize from Dexcom Share use the following variables.
* `CONNECT_SOURCE=dexcomshare`
* `CONNECT_SHARE_ACCOUNT_NAME=`
* `CONNECT_SHARE_PASSWORD=`

Optional, `CONNECT_SHARE_REGION` and `CONNECT_SHARE_SERVER` do the same thing, only specify one.
* `CONNECT_SHARE_REGION=`  `ous` or `us`. `us` is the default if nothing is
  provided.  Selecting `us` sets `CONNECT_SHARE_SERVER` to `share2.dexcom.com`.
  Selecting `ous` here sets `CONNECT_SHARE_SERVER` to `shareous1.dexcom.com`.
* `CONNECT_SHARE_SERVER=` set the server domain to use.

Dexcom Share supports newer G7-era account responses that return
`{ accountId: "..." }` as well as older bare account IDs.


###### Glooko

> Note: Experimental.

To synchronize from Glooko use the following variables.
* `CONNECT_SOURCE=glooko`
* `CONNECT_GLOOKO_EMAIL=`
* `CONNECT_GLOOKO_PASSWORD=`
* `CONNECT_GLOOKO_TIMEZONE_OFFSET=0`
* `CONNECT_GLOOKO_DEVICE_ID=` optional stable device identity
* `CONNECT_GLOOKO_SERIAL_NUMBER=` optional stable serial number
* `CONNECT_GLOOKO_WEB_ORIGIN=` optional web origin override for regional/custom hosts
* `CONNECT_GLOOKO_AUTH_MODE=api` optional auth mode: `api`, `web`, or `auto`
* `CONNECT_GLOOKO_USE_V3_GRAPH=true` optional v3 graph CGM fallback when v2 returns no readings

By default, `CONNECT_GLOOKO_SERVER` is set to `api.glooko.com` because the
default value for `CONNECT_GLOOKO_ENV` is `default`.
* `CONNECT_GLOOKO_ENV` is the word `default` by defalt.  Other values are
  `eu`, `ca`, `development`, `production`, for `api.glooko.work`, and
  `externalapi.glooko.com`, respectively.
* `CONNECT_GLOOKO_SERVER` the hostname server to use - `api.glooko.com` by `default`, `eu.api.glooko.com` for EU users, or a more specific regional host such as `de-fr.api.glooko.com`.

If both, `CONNECT_GLOOKO_SERVER` and `CONNECT_GLOOKO_ENV` are set, only
`CONNECT_GLOOKO_SERVER` will be used.

`CONNECT_GLOOKO_AUTH_MODE=web` uses Glooko's web sign-in form with CSRF token
handling; `auto` tries API login first and falls back to web login on a 422
response. The optional v3 graph fallback fetches `cgmHigh`, `cgmNormal`, and
`cgmLow` series when v2 CGM readings are empty.

###### Libre Link Up
To synchronize from Libre Link Up use the following variables.
* `CONNECT_SOURCE=linkup`
* `CONNECT_LINK_UP_USERNAME=`
* `CONNECT_LINK_UP_PASSWORD=`

By default, `CONNECT_LINK_UP_SERVER` is set to `api-eu.libreview.io` because the
default value for `CONNECT_LINK_UP_REGION` is `EU`.
Other available values for `CONNECT_LINK_UP_REGION`:
  * `US`, `EU`, `EU2`, `DE`, `FR`, `JP`, `AP`, `AU`, `AE`, `CA`
* `CONNECT_LINK_UP_SERVER` may be used to override the region mapping with an explicit LibreView API host.
* `CONNECT_LINK_UP_VERSION` and `CONNECT_LINK_UP_PRODUCT` may be used when LibreLinkUp requires a newer client version or product identifier.

For folks connected to many patients, you can provide the patient ID by setting
the `CONNECT_LINK_UP_PATIENT_ID` variable.

###### Minimed Carelink

To synchronize from Medtronic Minimed Carelink, set the following
environment variables.
* `CONNECT_SOURCE=minimedcarelink`
* `CONNECT_CARELINK_USERNAME`
* `CONNECT_CARELINK_PASSWORD`
* `CONNECT_CARELINK_REGION` Either `eu` to set `CONNECT_CARELINK_SERVER` to
  `carelink.minimed.eu` or `us` to use `carelink.minimed.com`.

For folks using the new Many to Many feature, please provide the username of the
patient to follow using `CONNECT_CARELINK_PATIENT_USERNAME` variable.


##### Legacy Dexcom bridge (removed)

Use the `connect` plugin with `CONNECT_SOURCE=dexcomshare`. The bundled legacy
Share2Nightscout engine and `DEXCOM_BRIDGE_USE_LEGACY` fallback are removed;
if `DEXCOM_BRIDGE_USE_LEGACY` is still set, Nightscout logs that it is ignored.
Existing complete `BRIDGE_USER_NAME`/`BRIDGE_PASSWORD` credentials automatically
map to Connect; explicit Connect settings take precedence. `BRIDGE_SERVER=EU`
maps to the outside-US region and a custom hostname maps to `CONNECT_SHARE_SERVER`.
Legacy polling/retry settings no longer configure ingestion. Mixed legacy Dexcom
and non-Dexcom Connect configurations require operator migration.

See the [Dexcom migration guide](docs/runtime-upgrade.md#legacy-dexcom-bridge-retirement)
for settings, changed behavior and rollback. MiniMed migration is described below.

##### `mmconnect` (removed)

Add `connect` to `ENABLE` and use Nightscout Connect with `CONNECT_SOURCE=minimedcarelink`,
`CONNECT_CARELINK_USERNAME`, `CONNECT_CARELINK_PASSWORD` and
`CONNECT_COUNTRY_CODE` (the two-letter country where the account was created).
The bundled `minimed-connect-to-nightscout` engine is removed.

Complete `MMCONNECT_USER_NAME`/`MMCONNECT_PASSWORD` credentials map to Connect
when `connect` is in `ENABLE` and `CONNECT_COUNTRY_CODE` is supplied; explicit Connect values take precedence.
`MMCONNECT_SERVER=EU`/`US` maps to the corresponding Connect region. The country
cannot be inferred from that region, so missing country configuration prevents
the site from starting: Nightscout shows an error page naming the settings to add.

Legacy interval, retry, SGV-limit, verbose and raw-data storage flags are retired.
Connect owns scheduling and ingestion. Existing `carelink_raw` records are not
deleted. See the [MiniMed migration guide](docs/runtime-upgrade.md#legacy-minimed-mmconnect-retirement)
for configuration, changed behavior and validation before upgrading.

##### `pump` (Pump Monitoring)
  Generic Pump Monitoring for OpenAPS, MiniMed Connect, RileyLink, t:slim, with more on the way
  * Requires `DEVICESTATUS_ADVANCED="true"` to be set
  * `PUMP_ENABLE_ALERTS` (`false`) - Set to `true` to enable pump alerts for low battery, low reservoir and stale pump data.
  * `PUMP_WARN_ON_SUSPEND` (`false`) - With `PUMP_ENABLE_ALERTS=true`, set this to `true` to also warn when the pump reports a suspension. Battery and reservoir readings are optional for this warning.
  * `PUMP_FIELDS` (`reservoir battery`) - The fields to display by default.  Any of the following fields: `reservoir`, `battery`, `clock`, `status`, and `device`
  * `PUMP_RETRO_FIELDS` (`reservoir battery clock`) - The fields to display in retro mode. Any of the above fields.
  * `PUMP_WARN_CLOCK` (`30`) - The number of minutes ago that needs to be exceed before an alert is triggered.
  * `PUMP_URGENT_CLOCK` (`60`) - The number of minutes ago that needs to be exceed before an urgent alarm is triggered.
  * `PUMP_WARN_RES` (`10`) - The number of units remaining, a warning will be triggered when dropping below this threshold.
  * `PUMP_URGENT_RES` (`5`) - The number of units remaining, an urgent alarm will be triggered when dropping below this threshold.
  * `PUMP_WARN_BATT_P` (`30`) - The % of the pump battery remaining, a warning will be triggered when dropping below this threshold.
  * `PUMP_URGENT_BATT_P` (`20`) - The % of the pump battery remaining, an urgent alarm will be triggered when dropping below this threshold.
  * `PUMP_WARN_BATT_V` (`1.35`) - The voltage (if percent isn't available) of the pump battery, a warning will be triggered when dropping below this threshold.
  * `PUMP_URGENT_BATT_V` (`1.30`) - The  voltage (if percent isn't available) of the pump battery, an urgent alarm will be triggered when dropping below this threshold.
  * `PUMP_WARN_BATT_QUIET_NIGHT` (`false`) - Do not generate battery alarms at night.

##### `openaps` (OpenAPS)
  Integrated OpenAPS loop monitoring, uses these extended settings:
  * Requires `DEVICESTATUS_ADVANCED="true"` to be set
  * `OPENAPS_ENABLE_ALERTS` (`false`) - Set to `true` to enable notifications when OpenAPS isn't looping.  If OpenAPS is going to offline for a period of time, you can add an `OpenAPS Offline` event for the expected duration from Careportal to avoid getting alerts.
  * `OPENAPS_WARN` (`30`) - The number of minutes since the last loop that needs to be exceed before an alert is triggered
  * `OPENAPS_URGENT` (`60`) - The number of minutes since the last loop that needs to be exceed before an urgent alarm is triggered
  * **Show target, ISF, CR and sensitivity ratio in uploader units** adds available values from the latest suggestion to the pill. The uploader can use different glucose units from the dashboard. Older suggestions are omitted if a newer enactment is available.
  * `OPENAPS_FIELDS` (`status-symbol status-label iob meal-assist rssi`) - The fields to display by default.  Any of the following fields: `status-symbol`, `status-label`, `iob`, `meal-assist`, `freq`, and `rssi`
  * `OPENAPS_RETRO_FIELDS` (`status-symbol status-label iob meal-assist rssi`) - The fields to display in retro mode. Any of the above fields.
  * `OPENAPS_PRED_IOB_COLOR` (`#1e88e5`) - The color to use for IOB prediction lines. Colors can be in `#RRGGBB` format, but [other CSS color units](https://www.w3.org/TR/css-color-3/#colorunits) may be used as well.
  * `OPENAPS_PRED_COB_COLOR` (`#FB8C00`) - The color to use for COB prediction lines. Same format as above.
  * `OPENAPS_PRED_ACOB_COLOR` (`#FB8C00`) - The color to use for ACOB prediction lines. Same format as above.
  * `OPENAPS_PRED_ZT_COLOR` (`#00d2d2`) - The color to use for ZT prediction lines. Same format as above.
  * `OPENAPS_PRED_UAM_COLOR` (`#c9bd60`) - The color to use for UAM prediction lines. Same format as above.
  * `OPENAPS_COLOR_PREDICTION_LINES` (`true`) - Enables / disables the colored lines vs the classic purple color.

 Also see [Pushover](#pushover) and [IFTTT Maker](#ifttt-maker).

##### `loop` (Loop)
  iOS Loop app monitoring, uses these extended settings:
  * Requires `DEVICESTATUS_ADVANCED="true"` to be set
  * `LOOP_ENABLE_ALERTS` (`false`) - Set to `true` to enable notifications when Loop isn't looping.
  * `LOOP_WARN` (`30`) - The number of minutes since the last loop that needs to be exceeded before an alert is triggered
  * `LOOP_URGENT` (`60`) - The number of minutes since the last loop that needs to be exceeded before an urgent alarm is triggered
  * Add `loop` to `SHOW_FORECAST` to show forecasted BG.

For remote overrides, the following extended settings must be configured:
  * `LOOP_APNS_KEY` - Apple Push Notifications service (APNs) Key, created in the Apple Developer website.
  * `LOOP_APNS_KEY_ID` - The Key ID for the above key.
  * `LOOP_DEVELOPER_TEAM_ID` - Your Apple developer team ID.
  * `LOOP_PUSH_SERVER_ENVIRONMENT` - (optional) Set this to `production` if you are using a provisioning profile that specifies production aps-environment, such as when distributing builds via TestFlight.

If a Loop remote command fails, Careportal keeps the form open and displays the reason with a suggested next step:

  * Missing APNs configuration identifies the setting to check, such as `LOOP_APNS_KEY` or `LOOP_DEVELOPER_TEAM_ID`, without exposing its value.
  * Missing Loop settings, device tokens, or app identifiers direct you to check the profile upload from Loop.
  * Invalid carbs or bolus entries explain that the amount must be a number greater than zero. Unsupported commands are reported explicitly.
  * Recognized APNs failures retain the reason code and explain it. For example, `InvalidProviderToken` identifies a provider authentication problem and directs the Nightscout administrator to check the APNs signing key, key ID, and developer team ID. See [Apple's APNs error reference](https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns) for details.
  * Authorization failures ask you to reauthorize Nightscout access or have the administrator check your Loop command permissions.
  * Connection failures, timeouts, and empty error responses keep the form open with an explanation. If delivery cannot be confirmed, check Loop before submitting the command again. Commands are not automatically retried.

When APNs gives no clear answer, the message says it is not known whether Loop received the command, which may still arrive. Unexpected failures direct you to the Nightscout administrator and server logs. Full diagnostics remain in those logs; user-facing messages omit raw error objects, credentials, device tokens, filesystem paths, and other untrusted error text.

##### `override` (Override Mode)
  Additional monitoring for DIY automated insulin delivery systems to display real-time overrides such as Eating Soon or Exercise Mode:
  * Requires `DEVICESTATUS_ADVANCED="true"` to be set

##### `xdripjs` (xDrip-js)
  Integrated xDrip-js monitoring, uses these extended settings:
  * Requires `DEVICESTATUS_ADVANCED="true"` to be set
  * `XDRIPJS_ENABLE_ALERTS` (`false`) - Set to `true` to enable notifications when CGM state is not OK or battery voltages fall below threshold.
  * `XDRIPJS_STATE_NOTIFY_INTRVL` (`0.5`) - Set to number of hours between CGM state notifications
  * `XDRIPJS_WARN_BAT_V` (`300`) - The voltage of either transmitter battery, a warning will be triggered when dropping below this threshold.

##### `alexa` (Amazon Alexa)
  Integration with Amazon Alexa, [detailed setup instructions](docs/plugins/alexa-plugin.md)

##### `googlehome` (Google Home/DialogFLow) [broken]
  Integration with Google Home (via DialogFlow), [detailed setup instructions](docs/plugins/googlehome-plugin.md)

  Unfortunately this integration broke when [Google discontinued conversational actions](https://developers.google.com/assistant/ca-sunset). We'll keep this here for reference, in case it can be revived at some point in the future.

##### `speech` (Speech)
  Speech synthesis plugin. When enabled, speaks out the blood glucose values, IOB and alarms. Note you have to set the LANGUAGE setting on the server to get all translated alarms.

##### `cors` (CORS)
  Enabled [CORS](https://en.wikipedia.org/wiki/Cross-origin_resource_sharing) so other websites can make request to your Nightscout site, uses these extended settings:
  * `CORS_ALLOW_ORIGIN` (`*`) - Controls HTTP API CORS responses. Live Socket.IO connections use `SOCKET_ALLOWED_ORIGINS` separately.

##### `dbsize` (Database Size)
  Show size of Nightscout Database, as a percentage of declared available space or in MiB.

  Many deployments of Nightscout use free tier of MongoDB Atlas on Heroku, which is limited in size. After some time, as volume of stored data grows, it may happen that this limit is reached and system is unable to store new data. This plugin provides pill that indicates size of Database and shows (when configured) alarms regarding reaching space limit.

  **IMPORTANT:** This plugin can only check how much space database already takes, _but cannot infer_ max size available on server for it. To have correct alarms and realistic percentage, `DBSIZE_MAX` need to be properly set - according to your mongoDB hosting configuration.

  **NOTE:** This plugin rely on db.stats() for reporting _logical_ size of database, which may be different than _physical_ size of database on server. It may work for free tier of MongoDB on Atlas, since it calculate quota according to logical size too, but may fail for other hostings or self-hosted database with quota based on physical size. 
  
  **NOTE:** MongoDB Atlas quota is for **all** databases in cluster, while each instance will get only size of **its own database only**. It is ok when you only have **one** database in cluster (most common scenario) but will not work for multiple parallel databases. In such case, spliting known quota equally beetween databases and setting `DBSIZE_MAX` to that fraction may help, but wont be precise.

  All sizes are expressed as integers, in _Mebibytes_ `1 MiB == 1024 KiB == 1024*1024 B`

  * `DBSIZE_MAX` (`496`) - Maximal allowed size of database on your mongoDB server, in MiB. You need to adjust that value to match your database hosting limits - default value is for standard Heroku mongoDB free tier.
  * `DBSIZE_WARN_PERCENTAGE` (`60`) - Threshold to show first warning about database size. When database reach this percentage of `DBSIZE_MAX` size - pill will show size in yellow. 
  * `DBSIZE_URGENT_PERCENTAGE` (`75`) - Threshold to show urgent warning about database size. When database reach this percentage of `DBSIZE_MAX` size, it is urgent to do backup and clean up old data. At this percentage info pill turns red.
  * `DBSIZE_ENABLE_ALERTS` (`false`) - Set to `true` to enable notifications about database size.
  * `DBSIZE_IN_MIB` (`false`) - Set to `true` to display size of database in MiB-s instead of default percentage.
  
  This plugin should be enabled by default, if needed can be diasabled by adding `dbsize` to the list of disabled plugins, for example: `DISABLE="dbsize"`.

##### `webhook` (Webhook Notifier)
  Sends your latest glucose reading to another server, for example a display on your home network, each time a new reading arrives. Add `webhook` to `ENABLE` to turn it on. For each new reading it sends an HTTP `POST` with a JSON body of the form `{"source": "nightscout", "mgdl": 120, "mills": 1700000000000, "iso": "2023-11-14T22:13:20.000Z"}`; the value is always in mg/dl, whatever `DISPLAY_UNITS` is set to. The reading already present when Nightscout starts is not sent. A request that fails, times out after 5 seconds, or gets a response other than `2xx` is sent again the next time Nightscout checks for notifications, as long as it is still the latest reading. The request carries no token or password, so send it only to a server you control.

  The address is `<WEBHOOK_PROTOCOL>://<WEBHOOK_HOST>:<WEBHOOK_PORT><WEBHOOK_PATH>`, so the defaults give `http://localhost:3000/nightscout`. These settings are read straight from the environment when Nightscout starts, using exactly these upper-case names (not the `CUSTOMCONNSTR_` or lowercase forms other settings accept):
  * `WEBHOOK_PROTOCOL` (`http`) - `http` or `https`.
  * `WEBHOOK_HOST` (`localhost`) - The host name or IP address of the receiving server.
  * `WEBHOOK_PORT` (`3000`) - The port of the receiving server. The port is always part of the address, so for a standard `https` server set this to `443`.
  * `WEBHOOK_PATH` (`/nightscout`) - The path the reading is sent to. Start it with `/`.

#### Extended Settings
  Some plugins support additional configuration using extra environment variables.  These are prefixed with the name of the plugin and a `_`.  For example setting `MYPLUGIN_EXAMPLE_VALUE=1234` would make `extendedSettings.exampleValue` available to the `MYPLUGIN` plugin.

  Plugins only have access to their own extended settings, all the extended settings of client plugins will be sent to the browser.

  Values that look numeric are converted to numbers before the plugin sees them, and `on`/`true`/`off`/`false` are converted to booleans.  Settings whose value must reach the plugin as written — passwords, account names, and account or device identifiers — are listed in `stringSettings` in `lib/server/env.js` and are never converted to numbers.  Add yours there when you introduce one.

  * `DEVICESTATUS_ADVANCED` (`true`) - Defaults to true. Users who only have a single device uploading data to Nightscout can set this to false to reduce the data use of the site.
  * `DEVICESTATUS_DAYS` (`1`) - Defaults to 1, can optionally be set to 2. Users can use this to show 48 hours of device status data for in retro mode, rather than the default 24 hours. Setting this value to 2 will roughly double the bandwidth usage of nightscout, so users with a data cap may not want to update this setting.

#### Pushover
  In addition to the normal web based alarms, there is also support for [Pushover](https://pushover.net/) based alarms and notifications.

  To get started install the Pushover application on your iOS or Android device and create an account.

  Using that account login to [Pushover](https://pushover.net/), in the top left you’ll see your User Key, you’ll need this plus an application API Token/Key to complete this setup.

  You’ll need to [Create a Pushover Application](https://pushover.net/apps/build).  You only need to set the Application name, you can ignore all the other settings, but setting an Icon is a nice touch.  Maybe you'd like to use [this one](https://raw.githubusercontent.com/nightscout/cgm-remote-monitor/master/static/images/large.png)?

  Pushover is configured using the following Environment Variables:

    * `ENABLE` - `pushover` should be added to the list of plugin, for example: `ENABLE="pushover"`.
    * `PUSHOVER_API_TOKEN` - Used to enable pushover notifications, this token is specific to the application you create from in [Pushover](https://pushover.net/), ***[additional pushover information](#pushover)*** below.
    * `PUSHOVER_USER_KEY` - Your Pushover user key, can be found in the top left of the [Pushover](https://pushover.net/) site, this can also be a pushover delivery group key to send to a group rather than just a single user.  This also supports a space delimited list of keys.  To disable `INFO` level pushes set this to `off`.
    * `PUSHOVER_ALARM_KEY` - An optional Pushover user/group key, will be used for system wide alarms (level > `WARN`).  If not defined this will fallback to `PUSHOVER_USER_KEY`.  A possible use for this is sending important messages and alarms to a CWD that you don't want to send all notification too.  This also support a space delimited list of keys.  To disable Alarm pushes set this to `off`.
    * `PUSHOVER_ANNOUNCEMENT_KEY` - An optional Pushover user/group key, will be used for system wide user generated announcements.  If not defined this will fallback to `PUSHOVER_USER_KEY` or `PUSHOVER_ALARM_KEY`.  This also support a space delimited list of keys. To disable Announcement pushes set this to `off`.
    * `BASE_URL` - Used for pushover callbacks, usually the URL of your Nightscout site, use https when possible.
    * `API_SECRET` - Used for signing the pushover callback request for acknowledgments.

    If you never want to get info level notifications (treatments) use `PUSHOVER_USER_KEY="off"`
    If you never want to get an alarm via pushover use `PUSHOVER_ALARM_KEY="off"`
    If you never want to get an announcement via pushover use `PUSHOVER_ANNOUNCEMENT_KEY="off"`

    If only `PUSHOVER_USER_KEY` is set it will be used for all info notifications, alarms, and announcements

    For testing/development try [localtunnel](http://localtunnel.me/).

#### IFTTT Maker
 In addition to the normal web based alarms, and pushover, there is also integration for [IFTTT Webhooks](https://ifttt.com/maker_webhooks).

 With Maker you are able to integrate with all the other [IFTTT Services](https://ifttt.com/services).  For example you can send a tweet when there is an alarm, change the color of hue light, send an email, send and sms, and so much more.

 1. Setup IFTTT account: [login](https://ifttt.com/login) or [create an account](https://ifttt.com/join)
 2. Follow the  [Detailed IFTTT setup Instructions](docs/plugins/maker-setup.md)
 3. Configure Nightscout by setting these webpage environment variables:
  * `ENABLE` - `maker` should be added to the list of plugins, for example: `ENABLE="maker"`.
  * `MAKER_KEY` - Set this to your secret key (see  [[Detailed Instructions](docs/plugins/maker-setup.md) ) `MAKER_KEY="abcMyExampleabc123defjt1DeNSiftttmak-XQb69p"` This also supports a space delimited list of keys.
  * `MAKER_ANNOUNCEMENT_KEY` - An optional Maker key, will be used for system wide user generated announcements.  If not defined this will fallback to `MAKER_KEY`.  A possible use for this is sending important messages and alarms to another device that you don't want to send all notification too.  This also support a space delimited list of keys.

 Plugins can create custom events, but all events sent to IFTTT webhooks will be prefixed with `ns-`.  The core events are:
  * `ns-event` - This event is sent to the maker service for all alarms and notifications.  This is good catch all event for general logging.
  * `ns-allclear` - This event is sent to the maker service when an alarm has been ack'd or when the server starts up without triggering any alarms.  For example, you could use this event to turn a light to green.
  * `ns-info` - Plugins that generate notifications at the info level will cause this event to also be triggered.  It will be sent in addition to `ns-event`.
  * `ns-warning` - Alarms at the warning level with cause this event to also be triggered.  It will be sent in addition to `ns-event`.
  * `ns-urgent` - Alarms at the urgent level with cause this event to also be triggered.  It will be sent in addition to `ns-event`.
  * see the [full list of events](docs/plugins/maker-setup.md#events)


### Treatment Profile
  Some of the [plugins](#plugins) make use of a treatment profile that can be edited using the Profile Editor, see the link in the Settings drawer on your site.

  Treatment Profile Fields:

  * `timezone` (Time Zone) - time zone local to the patient. *Should be set.*
  * `units` (Profile Units) - blood glucose units used in the profile, either "mg/dl" or "mmol"
  * `dia` (Insulin duration) - value should be the duration of insulin action to use in calculating how much insulin is left active. Defaults to 3 hours.
  * `carbs_hr` (Carbs per Hour) - The number of carbs that are processed per hour, for more information see [#DIYPS](http://diyps.org/2014/05/29/determining-your-carbohydrate-absorption-rate-diyps-lessons-learned/).
  * `carbratio` (Carb Ratio) - grams per unit of insulin.
  * `sens` (Insulin sensitivity) How much one unit of insulin will normally lower blood glucose.
  * `basal` The basal rate set on the pump.
  * `target_high` - Upper target for correction boluses.
  * `target_low` - Lower target for correction boluses.

  Some example profiles are [here](docs/plugins/example-profiles.md).

## Setting environment variables
Easy to emulate on the commandline:

```bash
    echo 'MONGO_CONNECTION=mongodb://sally:sallypass@ds099999.mongolab.com:99999/nightscout' >> my.env
    echo 'MONGO_COLLECTION=entries' >> my.env
```

From now on you can run using
```bash
    $ (eval $(cat my.env | sed 's/^/export /') && PORT=1337 node server.js)
```

Your hosting provider probably has a way to set these through their GUI.

### Vagrant install

Optionally, use [Vagrant](https://www.vagrantup.com/) with the
included `Vagrantfile` and `bin/setup.sh` to install OS and node packages to
a virtual machine.

```bash
host$ vagrant up
host$ vagrant ssh
vm$ ./bin/setup.sh
```

The setup script will install OS packages then run `npm install`.

The Vagrant VM serves to your host machine only on 192.168.33.10, you can access
the web interface on [http://192.168.33.10:1337](http://192.168.33.10:1337)

More questions?
---------------

Feel free to [post an issue][issues], but read the [wiki][wiki] first.

[issues]: https://github.com/nightscout/cgm-remote-monitor/issues
[wiki]: https://github.com/nightscout/cgm-remote-monitor/wiki

### Browser testing suite provided by
[![BrowserStack][browserstack-img]][browserstack-url]

[browserstack-img]: /static/images/browserstack-logo.png
[browserstack-url]: https://www.browserstack.com/

License
---------------

[agpl-3]: http://www.gnu.org/licenses/agpl-3.0.txt

    cgm-remote-monitor - web app to broadcast cgm readings
    Copyright (C) 2017 Nightscout contributors.  See the COPYRIGHT file
    at the root directory of this distribution and at
    https://github.com/nightscout/cgm-remote-monitor/blob/master/COPYRIGHT

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU Affero General Public License as published
    by the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU Affero General Public License for more details.

    You should have received a copy of the GNU Affero General Public License
    along with this program.  If not, see <http://www.gnu.org/licenses/>.

### Third party Assets

The following third-party font assets have been converted from `.ttf` to WOFF2 using [woff2_compress](https://github.com/google/woff2); WOFF fallbacks are derived from the WOFF2 files. This project does not relicense these assets.

- The folder `static/font/ubuntu/` contains the Ubuntu font family, renamed in its font metadata as the Nightscout derivative following conversion. Glyphs and font metrics are unchanged. The fonts remain under the Ubuntu Font Licence Version 1.0; the original copyright and licence are included in that folder.

- The folder `static/font/open-sans/` contains a modified version of Open Sans and is licensed under SIL Open Font License 1.1.
