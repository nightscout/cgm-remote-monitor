'use strict';

const createSettings = require('../../settings');
const { readPredictionsMaxSize, readV1LocalizedTimestampDigits } = require('../env');
const deploymentTrustProxy = () => process.env.TRUST_PROXY ?? '';
const deploymentClientHeader = () => process.env.TRUST_PROXY_CLIENT_HEADER ?? '';
const environments = new WeakSet();

const CLIENT_KEYS = [
  'units', 'timeFormat', 'dayStart', 'dayEnd', 'nightMode', 'showSeconds', 'editMode',
  'showRawbg', 'customTitle', 'theme', 'alarmUrgentHigh', 'alarmUrgentHighMins',
  'alarmHigh', 'alarmHighMins', 'alarmLow', 'alarmLowMins', 'alarmUrgentLow',
  'alarmUrgentLowMins', 'alarmUrgentMins', 'alarmWarnMins', 'alarmTimeagoWarn',
  'alarmTimeagoWarnMins', 'alarmTimeagoUrgent', 'alarmTimeagoUrgentMins',
  'alarmPumpBatteryLow', 'language', 'scaleY', 'showPlugins', 'showForecast',
  'focusHours', 'heartbeat', 'showClockDelta', 'showClockLastTime',
  'authenticationPromptOnLoad'
];
const FEATURES = /^[a-z][a-z0-9_-]{0,63}$/;
const THRESHOLDS = ['bgHigh', 'bgTargetTop', 'bgTargetBottom', 'bgLow'];

// Plugin extended settings an operator may supply per tenant, by plugin name
// and setting name exactly as a single site's findExtendedSettings produces
// them from <PLUGIN>_<SETTING> (lib/server/env.js). Each value is typed; any
// other plugin or setting is not carried. Credentials (pushover, maker, loop
// APNs, connect/bridge/mmconnect) and the dbsize settings, which are not
// offered under multi, are deliberately absent.
const B = ['boolean'], N = ['number'], S = ['string'], C = ['string', 'number'];
const AGE = { info: N, warn: N, urgent: N, enableAlerts: B };
const EXTENDED = Object.freeze(Object.fromEntries(Object.entries({
  devicestatus: { advanced: B },
  timeago: { enableAlerts: B },
  ar2: { coneFactor: N },
  rawbg: { display: S },
  bolus: { renderFormat: S, renderFormatSmall: S, renderOver: N, notifyOver: N },
  basal: { render: S },
  profile: { multiple: B },
  iage: AGE,
  sage: AGE,
  cage: { ...AGE, display: S },
  bage: { ...AGE, display: S },
  errorcodes: { info: C, warn: C, urgent: C },
  upbat: { warn: N, urgent: N, enableAlerts: B },
  pump: { fields: S, retroFields: S, warnBattQuietNight: B, warnClock: N, urgentClock: N, warnRes: N, urgentRes: N,
    warnBattV: N, urgentBattV: N, warnBattP: N, urgentBattP: N, warnOnSuspend: B, enableAlerts: B },
  loop: { warn: N, urgent: N, enableAlerts: B },
  openaps: { fields: S, retroFields: S, warn: N, urgent: N, enableAlerts: B, predIobColor: S, predCobColor: S,
    predAcobColor: S, predZtColor: S, predUamColor: S, colorPredictionLines: B },
  xdripjs: { enableAlerts: B, warnBatV: N, stateNotifyIntrvl: N },
  bwp: { snooze: N, warn: N, urgent: N, snoozeMins: N },
  treatmentnotify: { includeBolusesOver: N, snoozeMins: N }
}).map(([plugin, keys]) => [plugin, Object.freeze({ ...keys })])));
const extendedObjects = new WeakSet();

function typed (value, types) {
  return types.includes(typeof value) && (typeof value !== 'number' || Number.isFinite(value)) &&
    (typeof value !== 'string' || value.length <= 256);
}

// The devicestatus values a single site reports when unset (lib/server/env.js
// findExtendedSettings). A tenant reports the same in its status route and
// realtime status frame. The one reader of `advanced`,
// lib/client/receiveddata.js, merges device status in delta frames, which
// tenant realtime sends as a single site does (decision no-realtime-fast-path);
// a removed status cannot be expressed as a delta, so realtime sends that
// change as a full frame (delta:false) and the browser drops it.
// `days` keeps its server behaviour: unset and 1 both load one day.
const DEVICESTATUS_REPORTED = Object.freeze({ advanced: true, days: 1 });

// A fresh object of primitives per call, so no tenant shares a reference.
// `reported` adds the single-site devicestatus defaults for the status views;
// the environment itself carries only what the operator supplied.
function projectExtended (input, reported = false) {
  const result = {};
  if (input && typeof input === 'object') {
    for (const [plugin, keys] of Object.entries(EXTENDED)) {
      const values = Object.hasOwn(input, plugin) ? input[plugin] : undefined;
      if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
      const carried = {};
      for (const [key, types] of Object.entries(keys)) {
        if (Object.hasOwn(values, key) && typed(values[key], types)) carried[key] = values[key];
      }
      if (Object.keys(carried).length) result[plugin] = carried;
    }
    // days is limited to the two values a single site honours, not just typed.
    if (input.devicestatus && [1, 2].includes(input.devicestatus.days)) {
      result.devicestatus = { ...result.devicestatus, days: input.devicestatus.days };
    }
  }
  if (reported) result.devicestatus = { ...DEVICESTATUS_REPORTED, ...result.devicestatus };
  return result;
}

function project (input, defaults) {
  const result = {};
  for (const key of CLIENT_KEYS) {
    const value = input && input[key];
    if (typeof value === typeof defaults[key] && ['string', 'number', 'boolean'].includes(typeof value) &&
        (typeof value !== 'number' || Number.isFinite(value))) result[key] = value;
    if (Array.isArray(defaults[key]) && Array.isArray(value) &&
        value.every(item => typeof item === 'number' && Number.isFinite(item))) result[key] = [...value];
  }
  if (Array.isArray(input && input.enable)) {
    result.enable = input.enable.filter(item => typeof item === 'string' && FEATURES.test(item));
  }
  if (input && input.thresholds) {
    result.thresholds = {};
    for (const key of THRESHOLDS) {
      if (typeof input.thresholds[key] === 'number' && Number.isFinite(input.thresholds[key])) {
        result.thresholds[key] = input.thresholds[key];
      }
    }
  }
  return result;
}

// Only tenant-owned display values and the typed plugin extended settings above
// enter this environment. In particular no provider credential, database,
// process setting or arbitrary nested extension is copied. The environment
// reads deployment-wide PREDICTIONS_MAX_SIZE, TRUST_PROXY (the peer list used
// by lib/server/client-ip.js) and V1_LOCALIZED_TIMESTAMP_DIGITS.
module.exports = function environment ({ settings: values = {}, extendedSettings = {} } = {}) {
  const settings = createSettings();
  const defaults = project(settings, settings);
  const projected = project(values, settings);
  const thresholds = { ...settings.thresholds, ...projected.thresholds };
  Object.assign(settings, projected, { thresholds });
  settings.enable = projected.enable || [...settings.DEFAULT_FEATURES];
  settings.filteredSettings = input => {
    // A tenant's own extended settings (the status route's extendedSettings)
    // show their typed projection; any other input shows display values only.
    if (extendedObjects.has(input)) return projectExtended(input, true);
    const shown = project(input, defaults);
    if ([1, 2].includes(input?.devicestatus?.days)) shown.devicestatus = { days: input.devicestatus.days };
    return shown;
  };
  const extended = projectExtended(extendedSettings);
  extendedObjects.add(extended);
  // Preserve the shipping default for legacy client string identities. This
  // storage behavior is fixed here, not supplied by display settings or by a
  // process-global environment belonging to another tenant.
  // predictionsMaxSize caps each OpenAPS prediction curve an API v1 status
  // stores (lib/server/devicestatus.js). It is the deployment's one
  // PREDICTIONS_MAX_SIZE, parsed as a single site parses it (lib/server/env.js:
  // unset or invalid 288, 0 no cap), the same for every tenant and never a
  // tenant setting.
  const env = { settings, extendedSettings: extended, uuidHandling: true, predictionsMaxSize: readPredictionsMaxSize(), trustProxy: deploymentTrustProxy(), trustProxyClientHeader: deploymentClientHeader(),
    v1LocalizedTimestampDigits: readV1LocalizedTimestampDigits() };
  environments.add(env);
  return env;
};
// A tenant's environment from its stored environment document (roadmap
// section 4.8): the single-site parser runs on the document, so settings,
// enabled features (ALARM_TYPES gives ar2 or simplealarms, as on a single
// site) and plugin extended settings are a single site's with the same
// environment. The owner layer then applies over it: an owner value or an
// operator pin always, an operator default only where the document sets
// nothing for that setting, a code default never (the parse already holds the
// single-site default). Secrets are present to the parser only as presence.
const SHOWN = CLIENT_KEYS.concat('palette', 'readings', 'enable', 'thresholds', 'alarmTypes', 'deNormalizeDates', 'adminNotifiesEnabled',
  [1, 2, 3, 4, 5, 6, 7, 8].flatMap(n => ['frameUrl' + n, 'frameName' + n]));
const ALIASES = Object.freeze({ DISPLAY_UNITS: 'units', SHOW_SECONDS: 'showSeconds' });
const envName = key => key.replace(/[\s-]+/g, '_').replace(/([a-z])([A-Z])/g, '$1_$2').replace(/([a-zA-Z])(\d)/g, '$1_$2').toUpperCase();
function documentSets (document, name) {
  if (name === 'enable') return ['ENABLE', 'DISABLE', 'ALARM_TYPES'].some(key => Object.hasOwn(document, key));
  if (name === 'DISPLAY_UNITS' || name === 'SHOW_SECONDS') return Object.hasOwn(document, name);
  return Object.hasOwn(document, envName(name));
}
// One parse per distinct document: the parser logs its threshold repairs, and
// a document changes rarely. Each call still gets its own settings object.
const parsed = new Map(), PARSED_MAX = 2048;
function parseDocument (document) {
  const key = JSON.stringify(document);
  let hit = parsed.get(key);
  if (!hit) {
    const tenantDocument = require('../../tenant-environment/document');
    const input = tenantDocument.parserInput(tenantDocument.check(document));
    const result = require('../settings-from-env').parse(input.settings, input.extended);
    const data = Object.fromEntries(Object.entries(result.settings).filter(([, value]) => typeof value !== 'function'));
    hit = Object.freeze({ data: JSON.stringify(data), extended: JSON.stringify(result.extendedSettings) });
    while (parsed.size >= PARSED_MAX) parsed.delete(parsed.keys().next().value);
  } else parsed.delete(key);
  parsed.set(key, hit);
  const settings = Object.assign(createSettings(), JSON.parse(hit.data));
  return { settings, extendedSettings: JSON.parse(hit.extended) };
}
let clientPlugins;
function clientExtended (extended) {
  if (!clientPlugins) {
    clientPlugins = require('../../plugins')({ settings: createSettings(), language: require('../../language')(),
      levels: require('../../levels'), moment: require('moment') });
  }
  return clientPlugins.extendedClientSettings(extended);
}
function fromDocument (document = {}, effective = {}) {
  const { settings, extendedSettings } = parseDocument(document);
  for (const [name, row] of Object.entries(effective)) {
    if (!row || row.source === 'code') continue;
    if (row.source === 'operator-default' && documentSets(document, name)) continue;
    if (THRESHOLDS.includes(name)) settings.thresholds[name] = row.value;
    else settings[ALIASES[name] || name] = structuredClone(row.value);
  }
  // An owner or operator THEME applies over the environment's display
  // settings as IMPORT_CONFIG does on a single site (lib/display-settings.js
  // applyImported), so the page and the client resolve the same theme. A
  // theme the parse already resolved resolves to itself.
  require('../../display-settings').applyImported(settings, { theme: settings.theme });
  const single = settings.filteredSettings;
  settings.filteredSettings = value => {
    // As a single site's status: client plugins' extended settings only.
    if (extendedObjects.has(value)) return single(clientExtended(value));
    const filtered = single(value);
    return Object.fromEntries(SHOWN.filter(key => Object.hasOwn(filtered, key)).map(key => [key, filtered[key]]));
  };
  extendedObjects.add(extendedSettings);
  const env = { settings, extendedSettings, uuidHandling: true, predictionsMaxSize: readPredictionsMaxSize(), trustProxy: deploymentTrustProxy(), trustProxyClientHeader: deploymentClientHeader(),
    v1LocalizedTimestampDigits: readV1LocalizedTimestampDigits() };
  environments.add(env);
  return env;
}
module.exports.fromDocument = fromDocument;
module.exports.isSafe = env => environments.has(env);
module.exports.CLIENT_KEYS = Object.freeze(CLIENT_KEYS);
module.exports.THRESHOLDS = Object.freeze(THRESHOLDS);
module.exports.EXTENDED = EXTENDED;
module.exports.DEVICESTATUS_REPORTED = DEVICESTATUS_REPORTED;
