'use strict';

// THEME has always supported browser overrides. Resolve the dashboard before
// the client binds plugins or events so a saved theme and server default can
// never produce different layouts and renderers. Template contents are inert:
// their duplicate IDs cannot be found by jQuery or the normal DOM selectors.
//
// `settings` is the client's settings (THEME, PALETTE, READINGS); a string is
// taken as a THEME value.
var display = require('../display-settings');

module.exports = function applyDashboardTheme (document, settings) {
  var shown = display.resolve(typeof settings === 'string' ? { theme: settings } : settings);
  var modern = display.isResponsive(shown);
  var html = document.documentElement;
  Array.prototype.slice.call(html.classList).forEach(function eachClass (name) {
    if (/^(theme|palette|readings)-/.test(name)) html.classList.remove(name);
  });
  display.htmlClasses(shown).forEach(function eachClass (name) { html.classList.add(name); });
  if (html.classList.contains('modern-ui') !== modern) {
    var alternate = document.getElementById('alternate-dashboard');
    if (alternate && alternate.content) {
      var chart = document.getElementById('chartContainer');
      // The classic chart lives outside #container.
      if (chart && !chart.closest('#container')) chart.parentNode.remove();
      var container = document.getElementById('container');
      if (container) container.remove();
      alternate.parentNode.insertBefore(alternate.content.cloneNode(true), alternate);
    }
  }
  html.classList.toggle('modern-ui', modern);
  var viewport = document.querySelector('meta[name="viewport"]');
  if (viewport) viewport.setAttribute('content', modern ?
    'width=device-width, initial-scale=1, viewport-fit=cover' :
    'width=device-width, maximum-scale=1, initial-scale=0.9, user-scalable=0');
};
