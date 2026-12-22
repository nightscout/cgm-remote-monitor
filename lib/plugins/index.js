'use strict';

function init (ctx) {

  var allPlugins = []
    , enabledPlugins = [];
  function plugins (name) {
    if (name) {
      return allPlugins.find(plugin => plugin.name === name);
    } else {
      return plugins;
    }
  }

  plugins.base = require('./pluginbase');

  var clientDefaultPlugins = [
    require('./bgnow')(ctx)
    , require('./rawbg')(ctx)
    , require('./direction')(ctx)
    , require('./timeago')(ctx)
    , require('./upbat')(ctx)
    , require('./ar2')(ctx)
    , require('./errorcodes')(ctx)
    , require('./iob')(ctx)
    , require('./cob')(ctx)
    , require('./careportal')(ctx)
    , require('./pump')(ctx)
    , require('./openaps')(ctx)
    , require('./xdripjs')(ctx)
    , require('./loop')(ctx)
    , require('./override')(ctx)
    , require('./boluswizardpreview')(ctx)
    , require('./cannulaage')(ctx)
    , require('./sensorage')(ctx)
    , require('./insulinage')(ctx)
    , require('./batteryage')(ctx)
    , require('./basalprofile')(ctx)
    , require('./bolus')(ctx) // fake plugin to hold extended settings
    , require('./boluscalc')(ctx) // fake plugin to show/hide
    , require('./profile')(ctx) // fake plugin to hold extended settings
    , require('./speech')(ctx)
    , require('./dbsize')(ctx)
  ];

  /*
  var serverDefaultPlugins = [
    require('./bgnow')(ctx)
    , require('./rawbg')(ctx)
    , require('./direction')(ctx)
    , require('./upbat')(ctx)
    , require('./ar2')(ctx)
    , require('./simplealarms')(ctx)
    , require('./errorcodes')(ctx)
    , require('./iob')(ctx)
    , require('./cob')(ctx)
    , require('./pump')(ctx)
    , require('./openaps')(ctx)
    , require('./xdripjs')(ctx)
    , require('./loop')(ctx)
    , require('./boluswizardpreview')(ctx)
    , require('./cannulaage')(ctx)
    , require('./sensorage')(ctx)
    , require('./insulinage')(ctx)
    , require('./batteryage')(ctx)
    , require('./treatmentnotify')(ctx)
    , require('./timeago')(ctx)
    , require('./basalprofile')(ctx)
    , require('./dbsize')(ctx)
    , require('./runtimestate')(ctx)
    , require('./webhook')(ctx) // NEW: Webhook plugin to send SGV updates to a local server address (e.g. Raspberry Pi)
  ];
*/

  function getServerDefaultPlugins () {
    var plugins = [
      require('./bgnow')(ctx)
      , require('./rawbg')(ctx)
      , require('./direction')(ctx)
      , require('./upbat')(ctx)
      , require('./ar2')(ctx)
      , require('./simplealarms')(ctx)
      , require('./errorcodes')(ctx)
      , require('./iob')(ctx)
      , require('./cob')(ctx)
      , require('./pump')(ctx)
      , require('./openaps')(ctx)
      , require('./xdripjs')(ctx)
      , require('./loop')(ctx)
      , require('./boluswizardpreview')(ctx)
      , require('./cannulaage')(ctx)
      , require('./sensorage')(ctx)
      , require('./insulinage')(ctx)
      , require('./batteryage')(ctx)
      , require('./treatmentnotify')(ctx)
      , require('./timeago')(ctx)
      , require('./basalprofile')(ctx)
      , require('./dbsize')(ctx)
      , require('./runtimestate')(ctx)
    ];

  // Only load webhook plugin in Node/server (avoid webpack/browser bundling).
  // NOTE: Use eval('require') so webpack won't statically include './webhook' in the client bundle.
  if (typeof process !== 'undefined' && process.versions && process.versions.node) {
      var req = eval('require');
      plugins.push(req('./webhook')(ctx));
    }

    return plugins;
  }

  /*
  plugins.registerServerDefaults = function registerServerDefaults () {
    plugins.register(serverDefaultPlugins);
    return plugins;
  };
*/

  plugins.registerServerDefaults = function registerServerDefaults () {
    plugins.register(getServerDefaultPlugins());
    return plugins;
  };
  
  plugins.registerClientDefaults = function registerClientDefaults () {
    plugins.register(clientDefaultPlugins);
    return plugins;
  };

  // `ENABLE` is matched against the registered plugin name, and for these
  // plugins that is not the name of the file that defines them. An operator who
  // writes the file name gets no plugin, no warning and a site that looks fine,
  // so keep the mapping here and use it to say what was probably meant.
  // `tests/plugins.test.js` fails if a plugin is added whose file name differs
  // from its registered name without an entry here.
  plugins.moduleNameAliases = {
    boluswizardpreview: 'bwp'
    , cannulaage: 'cage'
    , sensorage: 'sage'
    , insulinage: 'iage'
    , batteryage: 'bage'
    , basalprofile: 'basal'
  };

  var warnedEnableEntries = {};

  function editDistance (a, b) {
    var prev = [];
    var i;
    for (i = 0; i <= b.length; i++) prev[i] = i;
    for (i = 1; i <= a.length; i++) {
      var current = [i];
      for (var j = 1; j <= b.length; j++) {
        current[j] = Math.min(
          prev[j] + 1
          , current[j - 1] + 1
          , prev[j - 1] + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1)
        );
      }
      prev = current;
    }
    return prev[b.length];
  }

  // Only suggest when there is a plausible intended plugin. `ENABLE` also
  // carries features that are not plugins at all (`delta`, `devicestatus`,
  // `food`, `cors`, `bridge`), and plugins that are registered only on the
  // other side of the client/server split, so warning on every unmatched entry
  // would be noise on a stock install.
  function suggestPluginName (entry) {
    if (Object.prototype.hasOwnProperty.call(plugins.moduleNameAliases, entry)) {
      return plugins.moduleNameAliases[entry];
    }

    var best = null;

    // Two edits is half of a four-letter word, and `ENABLE` carries several of
    // those (`food` is two edits from `loop`, `cors` two from `cob`), so scale
    // the tolerance with the length of the entry.
    var tolerance = entry.length > 4 ? 2 : 1;

    function consider (candidate, pluginName) {
      if (!candidate) return;
      var distance = editDistance(entry, candidate);
      if (distance <= tolerance && (!best || distance < best.distance)) {
        best = { name: pluginName, distance: distance };
      }
    }

    Object.keys(plugins.moduleNameAliases).forEach(function eachAlias (alias) {
      consider(alias, plugins.moduleNameAliases[alias]);
    });
    allPlugins.forEach(function eachPlugin (plugin) {
      consider(plugin.name, plugin.name);
    });

    return best && best.name;
  }

  function warnAboutUnmatchedEnableEntries (enable) {
    var entries = Array.isArray(enable) ? enable : String(enable).split(/\s+/);

    entries.forEach(function eachEntry (entry) {
      if (!entry || warnedEnableEntries[entry]) return;
      if (allPlugins.some(function matches (plugin) { return plugin.name === entry; })) return;

      var suggestion = suggestPluginName(entry);
      if (!suggestion) return;

      warnedEnableEntries[entry] = true;
      console.warn('ENABLE lists "' + entry + '", which is not a plugin name, so nothing was enabled for it. Did you mean "' + suggestion + '"?');
    });
  }

  plugins.register = function register (all) {
    all.forEach(function eachPlugin (plugin) {
      allPlugins.push(plugin);
    });

    enabledPlugins = [];

    var enable = ctx?.settings?.enable;

    function isEnabled (plugin) {
      //TODO: unify client/server env/app
      return enable && enable.indexOf(plugin.name) > -1;
    }

    allPlugins.forEach(function eachPlugin (plugin) {
      plugin.enabled = isEnabled(plugin);
      if (plugin.enabled) {
        enabledPlugins.push(plugin);
      }
    });

    if (enable) {
      warnAboutUnmatchedEnableEntries(enable);
    }
  };
  plugins.isPluginEnabled = function isPluginEnabled (pluginName) {
    var p = enabledPlugins.find(plugin => plugin.name === pluginName);
    return p !== undefined;
  }

  plugins.getPlugin = function getPlugin (pluginName) {
    return enabledPlugins.find(plugin => plugin.name === pluginName);
  }

  plugins.eachPlugin = function eachPlugin (f) {
    allPlugins.forEach(f);
  };

  plugins.eachEnabledPlugin = function eachEnabledPlugin (f) {
    enabledPlugins.forEach(f);
  };

  //these plugins are either always on or have custom settings
  plugins.specialPlugins = 'ar2 bgnow delta direction timeago upbat rawbg errorcodes profile bolus';
  plugins.shownPlugins = function(sbx) {
    return enabledPlugins.filter(function filterPlugins (plugin) {
      return plugins.specialPlugins.indexOf(plugin.name) > -1 || (sbx && sbx.showPlugins && sbx.showPlugins.indexOf(plugin.name) > -1);
    });
  };

  plugins.eachShownPlugins = function eachShownPlugins (sbx, f) {
    plugins.shownPlugins(sbx).forEach(f);
  };
  plugins.hasShownType = function hasShownType (pluginType, sbx) {
    return plugins.shownPlugins(sbx).find(function findWithType (plugin) {
      return plugin.pluginType === pluginType;
    }) !== undefined;
  };

  // One plugin's failure skips that plugin only: the pass carries on with
  // every other plugin, so their properties, alarms and the data update still
  // go out. A failure is logged once (again only if its reason changes, and
  // once when it recovers), without the record or the error's message, which
  // can quote stored values. The plugins that failed in this pass are kept on
  // the sandbox: the server tells every viewer (requestDisplayNotice) and the
  // browser marks their pills unavailable (updateVisualisations).
  var failing = new Map();
  var DISPLAY_NOTICE_PLUGIN = { name: 'datastatus', label: 'Data status' };

  function failureReason (error) {
    return require('../data/stored-record-guard').reasonForLog(error);
  }

  function pluginFailed (sbx, plugin, phase, error) {
    var key = plugin.name + ':' + phase;
    var reason = failureReason(error);
    if (failing.get(key) !== reason) {
      failing.set(key, reason);
      console.error('Plugin error on ' + phase + '(): ' + plugin.name + ' is skipped until it recovers: ' + reason);
    }
    if (sbx && sbx.pluginFailures) sbx.pluginFailures[plugin.name] = phase;
  }

  function pluginRan (plugin, phase) {
    var key = plugin.name + ':' + phase;
    if (failing.has(key)) {
      failing.delete(key);
      console.info('Plugin ' + plugin.name + ' ran ' + phase + '() again');
    }
  }

  function translate (text) {
    return ctx && ctx.language && typeof ctx.language.translate === 'function' ? ctx.language.translate(text) : text;
  }

  plugins.setProperties = function setProperties (sbx) {
    // A new pass: no plugin has failed in it yet.
    sbx.pluginFailures = {};
    plugins.eachEnabledPlugin(function eachPlugin (plugin) {
      if (plugin.setProperties) {
        try {
          plugin.setProperties(sbx.withExtendedSettings(plugin));
          pluginRan(plugin, 'setProperties');
        } catch (error) {
          pluginFailed(sbx, plugin, 'setProperties', error);
        }
      }
    });
  };

  plugins.checkNotifications = function checkNotifications (sbx) {
    if (!sbx.pluginFailures) sbx.pluginFailures = {};
    plugins.eachEnabledPlugin(function eachPlugin (plugin) {
      if (plugin.checkNotifications) {
        try {
          plugin.checkNotifications(sbx.withExtendedSettings(plugin));
          pluginRan(plugin, 'checkNotifications');
        } catch (error) {
          pluginFailed(sbx, plugin, 'checkNotifications', error);
        }
      }
    });
    requestDisplayNotice(sbx);
  };

  // On the server, after the plugins' own requests: one announcement on the
  // main display while a treatment carrying insulin or carbs is left out of
  // the data (lib/data/dataloader.js) or a plugin failed in this pass. It is
  // the announcement every viewer already sees; it stops when the cause does.
  function requestDisplayNotice (sbx) {
    if (sbx.runtimeEnvironment !== 'server' || !sbx.notifications || typeof sbx.notifications.requestNotify !== 'function') return;
    var parts = [];
    var leftOut = sbx.data && sbx.data.clinicalRecordsLeftOut;
    if (leftOut > 0) {
      parts.push(translate(require('../data/stored-record-guard').CLINICAL_NOTICE.message));
    }
    var failed = Object.keys(sbx.pluginFailures || {}).map(function label (name) {
      var plugin = allPlugins.find(function byName (p) { return p.name === name; });
      return translate((plugin && plugin.label) || name);
    });
    if (failed.length) {
      parts.push(translate('Some checks could not run:') + ' ' + failed.join(', ') + '. '
        + translate('Their alarms and values may be out of date.'));
    }
    if (!parts.length) return;
    sbx.notifications.requestNotify({
      level: sbx.levels ? sbx.levels.INFO : 0
      , title: translate(leftOut > 0 ? require('../data/stored-record-guard').CLINICAL_NOTICE.title : 'Some checks could not run')
      , message: parts.join(' ')
      , plugin: DISPLAY_NOTICE_PLUGIN
      , group: 'Data status'
      , isAnnouncement: true
    });
  }

  plugins.visualizeAlarm = function visualizeAlarm (sbx, alarm, alarmMessage) {
    plugins.eachShownPlugins(sbx, function eachPlugin (plugin) {
      if (plugin.visualizeAlarm) {
        try {
          plugin.visualizeAlarm(sbx.withExtendedSettings(plugin), alarm, alarmMessage);
        } catch (error) {
          console.error('Plugin error on visualizeAlarm(): ', plugin.name, error);
        }
      }
    });
  };

  // In the browser, a pill whose plugin failed in this pass says it is
  // unavailable instead of keeping its last value.
  function markUnavailable (sbx, plugin) {
    if (!sbx.pluginBase || typeof sbx.pluginBase.updatePillText !== 'function') return;
    if (typeof plugin.pluginType !== 'string' || plugin.pluginType.indexOf('pill-') !== 0) return;
    try {
      sbx.pluginBase.updatePillText(plugin, {
        label: translate(plugin.label || plugin.name)
        , value: '?'
        , pillClass: 'warn'
        , info: [{ label: translate('Unavailable'), value: translate('This value could not be calculated and may be out of date.') }]
      });
    } catch (error) {
      console.error('Could not mark the pill unavailable: ' + plugin.name + ': ' + failureReason(error));
    }
  }

  plugins.updateVisualisations = function updateVisualisations (sbx) {
    plugins.eachShownPlugins(sbx, function eachPlugin (plugin) {
      if (plugin.updateVisualisation) {
        if (sbx.pluginFailures && sbx.pluginFailures[plugin.name]) {
          markUnavailable(sbx, plugin);
          return;
        }
        try {
          plugin.updateVisualisation(sbx.withExtendedSettings(plugin));
          pluginRan(plugin, 'updateVisualisation');
        } catch (error) {
          pluginFailed(sbx, plugin, 'updateVisualisation', error);
          markUnavailable(sbx, plugin);
        }
      }
    });
  };

  plugins.getAllEventTypes = function getAllEventTypes (sbx) {
    var all = [];
    plugins.eachEnabledPlugin(function eachPlugin (plugin) {
      if (plugin.getEventTypes) {
        var eventTypes = plugin.getEventTypes(sbx.withExtendedSettings(plugin));
        if (Array.isArray(eventTypes)) {
          all = all.concat(eventTypes);
        }
      }
    });

    return all;
  };

  plugins.enabledPluginNames = function enabledPluginNames () {
    return enabledPlugins.map(function mapped (plugin) {
      return plugin.name;
    }).join(' ');
  };

  plugins.extendedClientSettings = function extendedClientSettings (allExtendedSettings) {
    var clientSettings = {};
    clientDefaultPlugins.forEach(function eachClientPlugin (plugin) {
      clientSettings[plugin.name] = allExtendedSettings[plugin.name];
    });

    //HACK:  include devicestatus
    clientSettings.devicestatus = allExtendedSettings.devicestatus;

    return clientSettings;
  };

  return plugins();

}

module.exports = init;
