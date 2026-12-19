'use strict';

// The single-site settings parser, as one function of an environment map.
// lib/server/env.js runs it on the process environment; a multitenant tenant
// runs it on its stored environment document (lib/tenant-environment), so a
// tenant's settings, enabled features and plugin extended settings are what a
// single site with the same environment would have (roadmap section 4.8).
const envValue = require('../utils/env-value');

function camelCase (str) {
  return str
    .split('_')
    .map((word, index) => {
      if (index === 0) {
        return word.toLowerCase();
      }
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join('');
}

function read (source, varName, defaultValue) {
  var value = envValue(source, varName);

  if (varName == 'DISPLAY_UNITS') {
    if (value && value.toLowerCase().includes('mmol')) {
      value = 'mmol';
    } else {
      value = defaultValue;
    }
  }

  return value != null ? value : defaultValue;
}

function readTruthy (source, varName, defaultValue) {
  var value = read(source, varName, defaultValue);
  if (typeof value === 'string' && (value.toLowerCase() === 'on' || value.toLowerCase() === 'true')) { value = true; } else if (typeof value === 'string' && (value.toLowerCase() === 'off' || value.toLowerCase() === 'false')) { value = false; } else { value = defaultValue }
  return value;
}

// settings.eachSettingAsEnv over `source`: DISPLAY_UNITS stands for UNITS and
// defaults to mg/dl. Then the display settings (THEME resolved with its
// aliases, PALETTE, READINGS), as lib/display-settings.js applyServer.
function applySettings (settings, source) {
  var envNameOverrides = {
    UNITS: 'DISPLAY_UNITS'
  };

  var envDefaultOverrides = {
    DISPLAY_UNITS: 'mg/dl'
  };

  settings.eachSettingAsEnv(function settingFromEnv (name) {
    var envName = envNameOverrides[name] || name;
    return read(source, envName, envDefaultOverrides[envName]);
  });
  require('../display-settings').applyServer(settings, function displayFromEnv (name) {
    return read(source, name);
  });
}

// <PLUGIN>_<SETTING> for every enabled plugin, as a single site reads them.
function extendedSettingsFrom (envs, enable) {
  var extended = {};

  extended.devicestatus = {};
  extended.devicestatus.advanced = true;
  extended.devicestatus.days = 1;
  if (envs['DEVICESTATUS_DAYS'] && envs['DEVICESTATUS_DAYS'] == '2') extended.devicestatus.days = 1;

  function normalizeEnv (key) {
    return key.toUpperCase().replace('CUSTOMCONNSTR_', '');
  }

  // Settings listed here stay strings and are never converted to numbers.
  //
  // The conversion below turns any value that looks numeric into a Number,
  // which is wrong for credentials and identifiers. A Dexcom account name can
  // be a phone number, and Number('+15551234567') drops the leading plus; a
  // password of 007700 loses its leading zeros; a password of 0 becomes falsy
  // and reads as unset. Each reaches the service as a different value than the
  // operator typed, and the login fails.
  //
  // Add a setting here when its value has to reach the plugin as written.
  var stringSettings = {
    connect: ['shareAccountName', 'sharePassword', 'carelinkUsername', 'carelinkPassword'
             , 'carelinkPatientUsername', 'glookoPassword', 'glookoSerialNumber'
             , 'glookoDeviceId', 'linkUpPassword', 'sourceApiSecret']
  , loop: ['apnsKeyId', 'developerTeamId']
  , bridge: ['userName', 'password']
  , mmconnect: ['userName', 'password']
  };

  function isStringSetting (plugin, setting) {
    return !!stringSettings[plugin] && stringSettings[plugin].indexOf(setting) > -1;
  }

  enable.forEach(function eachEnable (enable) {
    if (enable.trim()) {
      Object.entries(envs).forEach(([key, value]) => {
        var env = normalizeEnv(key);
        if (env.startsWith(enable.toUpperCase() + '_')) {
          var split = env.indexOf('_');
          if (split > -1 && split <= env.length) {
            var exts = extended[enable] || {};
            extended[enable] = exts;
            var ext = camelCase(env.substring(split + 1).toLowerCase());
            if (!isNaN(value) && !isStringSetting(enable, ext)) { value = Number(value); }
            if (typeof value === 'string' && (value.toLowerCase() === 'on' || value.toLowerCase() === 'true')) { value = true; }
            if (typeof value === 'string' && (value.toLowerCase() === 'off' || value.toLowerCase() === 'false')) { value = false; }
            exts[ext] = value;
          }
        }
      });
    }
  });
  return extended;
}

// TREATMENTS_AUTH=off grants anonymous careportal on a single site.
function applyTreatmentsAuth (settings, source) {
  if (!readTruthy(source, 'TREATMENTS_AUTH', true)) {
    settings.authDefaultRoles = settings.authDefaultRoles || "";
    settings.authDefaultRoles += ' careportal';
  }
}

// The whole parse for one environment map. `settingsSource` is what the
// settings read (it may stand a marker in for a secret, so presence still
// enables a feature); `extendedSource` is what plugins read.
function parse (settingsSource, extendedSource = settingsSource) {
  const settings = require('../settings')();
  applySettings(settings, settingsSource);
  const extendedSettings = extendedSettingsFrom(extendedSource, settings.enable);
  applyTreatmentsAuth(settings, settingsSource);
  return { settings, extendedSettings };
}

module.exports = { camelCase, read, readTruthy, applySettings, extendedSettingsFrom, applyTreatmentsAuth, parse };
