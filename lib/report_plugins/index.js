'use strict';


function init(ctx) {
  const consts = {
        SCALE_LINEAR: 0
      , SCALE_LOG: 1
      , ORDER_OLDESTONTOP: 0
      , ORDER_NEWESTONTOP: 1
      }
    // Each report is a folder whose index.js is a manifest (REPORTS-concept.md
    // #9.3: 'plugin = folder with a manifest'). require.context is the Webpack
    // equivalent of Vite's import.meta.glob and collects the folders for the
    // bundle; there are no external plugins, so auto-registration is safe. The
    // manifest's 'order' controls the tab order.
    , allPlugins = (function collect () {
        const context = require.context('./', true, /^\.\/[^/]+\/index\.js$/);
        return context.keys()
          .map(function (key) { return context(key)(ctx); })
          .sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
      })();

  consts.scaleYFromSettings = function scaleYFromSettings (client) {
    return client.settings.scaleY === 'linear' ? consts.SCALE_LINEAR : consts.SCALE_LOG;
  };
  function plugins(name) {
    if (name) {
      return allPlugins && Array.isArray(allPlugins) ?
        allPlugins.find(plugin => plugin && plugin.name === name) : null;
    } else {
      return plugins;
    }
  }
  plugins.eachPlugin = function eachPlugin(f) {
    allPlugins?.forEach(f);
  };

  plugins.consts = consts;

  plugins.utils = require('./utils')({
    //TODO: refactor so all this happens after init somehow
    //  until then use some defaults so things don't blow up
    language: ctx.language
    , settings: {}
  });

  plugins.addHtmlFromPlugins = function addHtmlFromPlugins(client) {
    plugins.eachPlugin(function addHtml(plugin) {
      // add main plugin html
      if (plugin.html && ! $('#' + plugin.name + '-placeholder').length) {
        $('#pluginchartplaceholders').append($('<div>').attr('id',plugin.name + '-placeholder').addClass('tabplaceholder').css('display','none').append(plugin.html(client)));
      }
      // add menu item
      if (plugin.html && ! $('#' + plugin.name).length) {
        $('#tabnav').append($('<li>').attr('id',plugin.name).addClass('menutab').append(client.translate(plugin.label)));
      }
      // add mobile dropdown option, mirroring the tab list
      if (plugin.html && ! $('#report-select option[value="' + plugin.name + '"]').length) {
        $('#report-select').append($('<option>').attr('value',plugin.name).append(client.translate(plugin.label)));
      }
    });
    // select 1st tab, leaving an existing selection alone
    if (! $('#tabnav > li.selected').length) {
      const initialTab = $('#tabnav > li:first').addClass('selected');
      $('#report-select').val(initialTab.attr('id'));
      // show 1st report
      $('#pluginchartplaceholders > div:first').css('display','');
    }
  };

  return plugins();

}

module.exports = init;
