'use strict';
const numberFormat = require('../report/number-format');

const moment = window.moment;
const times = require('../times');
const d3 = (global && global.d3) || require('../d3.mjs');
const plainAxis = require('../report/plain-axis');
const htmlUtils = require('../utils/html');
const glucoseTrace = require('../client/glucose-trace');
const dateFormat = require('../report/date-format');

// Thin presenter for the Day-to-day report. It computes a plain per-day
// view-model (chart data, options, drawing deps and the insulin-distribution
// values) and pushes it into the Svelte view (daytoday-view.svelte), which owns
// the card grid, the D3 chart hosts and the distribution cards. The view
// instance is set in html() and consumed by report() (REPORTS-concept_DE.md,
// Abschnitt 4.2 / 9.6).

let viewInstance = null;

const daytoday = {
  name: 'daytoday'
  , label: 'Day to day'
  , pluginType: 'report'
  , lazy: true
};

function init () {
  return daytoday;
}

module.exports = init;

daytoday.html = function html (client) {
  const reportStorage = require('../report/reportstorage');
  const mountSvelte = require('../report/svelte-mount');
  const DaytodayView = require('../report/daytoday-view.svelte').default;
  const translate = client.translate;
  const formatted = numberFormat(client);
  const isNarrowScreen = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 600px)').matches;
  const option = (id, key, text, cls) => `<label><input type="checkbox" id="${id}" ${reportStorage.getValue(key) ? 'checked' : ''}><span${cls ? ` class="${cls}"` : ''}>${text}</span></label>`;
  const group = (title, options) => '<fieldset class="daily-option-group"><legend>' + title + '</legend>' + options.join('') + '</fieldset>';

  const control = '<h2 class="no-print">' + translate('Day to day') + '</h2>' +
      '<b class="daily-report-hint no-print">' + translate('To see this report, press SHOW while in this view') + '</b>' +
      '<details class="daily-display-controls no-print"' + (isNarrowScreen() ? '' : ' open') + '>' +
      '<summary>' + translate('Display') + '</summary>' +
      '<div class="daily-option-groups">' +
      group(translate('Glucose'), [
        option('rp_optionsraw', 'raw', translate('Raw'), 'daily-option-raw'),
        option('rp_optionspredicted', 'predicted', translate('Predictions'), 'daily-option-predicted'),
        option('rp_optionsopenaps', 'openAps', translate('OpenAPS'), 'daily-option-predicted')
      ]) +
      group(translate('Insulin'), [
        option('rp_optionsinsulin', 'insulin', translate('Insulin'), 'daily-option-insulin'),
        option('rp_optionsiob', 'iob', translate('IOB'), 'daily-option-insulin'),
        option('rp_optionsbasal', 'basal', translate('Basal rate'), 'daily-option-basal'),
        option('rp_optionsdistribution', 'insulindistribution', translate('Insulin distribution'), 'daily-option-insulin')
      ]) +
      group(translate('Carbs'), [
        option('rp_optionscarbs', 'carbs', translate('Carbs'), 'daily-option-carbs'),
        option('rp_optionscob', 'cob', translate('COB'), 'daily-option-carbs'),
        option('rp_optionsfood', 'food', translate('Food'))
      ]) +
      group(translate('Events'), [
        option('rp_optionsnotes', 'notes', translate('Notes')),
        option('rp_optionsbgcheck', 'bgcheck', translate('BG Check'), 'daily-option-bgcheck'),
        option('rp_optionsothertreatments', 'othertreatments', translate('View all treatments'))
      ]) +
      '<fieldset class="daily-option-group daily-option-appearance"><legend>' + translate('Appearance') + '</legend>' +
      '<label for="rp_size">' + translate('Size') + '</label>' +
      '<select id="rp_size">' +
      '  <option x="800" y="250">800x250px</option>' +
      '  <option x="1000" y="300">1000x300px</option>' +
      '  <option x="1200" y="400">1200x400px</option>' +
      '  <option x="1550" y="600" selected>1550x600px</option>' +
      '  <option x="2400" y="800">2400x800px</option>' +
      '</select>' +
      '<label for="rp_scale">' + translate('Scale') + '</label>' +
      '<select id="rp_scale">' +
      '  <option value="linear" selected>' + translate('Linear') + '</option>' +
      '  <option value="log">' + translate('Logarithmic') + '</option>' +
      '</select>' +
      '</fieldset>' +
      '</div>' +
      `<div id="rp_predictedSettings" class="daily-predicted-settings" ${reportStorage.getValue('predicted') ? '' : 'hidden'}>` +
      '<label>' + translate('Truncate predictions: ') +
      `<input type="checkbox" id="rp_optionsPredictedTruncate" ${reportStorage.getValue('predictedTruncate') ? "checked" : ""}></label>` +
      '<span>' + translate('Predictions offset') + ': ' +
      '<b><span id="rp_predictedOffset"></span> minutes</b></span>' +
      '<span class="daily-predicted-buttons">' +
      '<input type="button" onclick="Nightscout.predictions.moreBackward();" value="' + translate('-30 min') + '">' +
      '<input type="button" onclick="Nightscout.predictions.backward();" value="' + translate('-5 min') + '">' +
      '<input type="button" onclick="Nightscout.predictions.reset();" value="' + translate('Zero') + '">' +
      '<input type="button" onclick="Nightscout.predictions.forward();" value="' + translate('+5 min') + '">' +
      '<input type="button" onclick="Nightscout.predictions.moreForward();" value="' + translate('+30 min') + '">' +
      '</span>' +
      '</div>' +
      '</details>';

  // The control markup (options, appearance, prediction offset) stays static;
  // the Svelte view owns the #daytodaycharts card grid that follows it.
  const wrapper = document.createElement('div');
  wrapper.innerHTML = control;
  const viewNode = mountSvelte(DaytodayView, {
    translate: translate
    , fixed: formatted.fixed
    , rounded: formatted.rounded
  });
  viewInstance = viewNode.svelteInstance;
  wrapper.appendChild(viewNode);
  return wrapper;
};

daytoday.report = function report_daytoday (datastorage, sorteddaystoshow, options) {
  const Nightscout = window.Nightscout;
  const client = Nightscout.client;
  const fixed = numberFormat(client).fixed;
  const rounded = numberFormat(client).rounded;
  const translate = client.translate;
  const profile = client.sbx.data.profile;
  const report_plugins = Nightscout.report_plugins;
  const scaledTreatmentBG = report_plugins.utils.scaledTreatmentBG;
  const basalReport = require('../report/basal-adjustments').prepare(profile, datastorage, moment);
  const basalProfile = basalReport.profile;

  const premium = client.settings.theme === 'modern';
  const padding = premium ? {top: 30, right: 24, bottom: 28, left: 48} : {top: 15, right: 22, bottom: 30, left: 35};
  const predOffset = Nightscout.predictions.offset;

  const env = {
    client, profile, datastorage, premium, padding,
    translate, fixed, rounded, scaledTreatmentBG,
    consts: report_plugins.consts,
    dateFormat, glucoseTrace, plainAxis, htmlUtils, times, moment,
    basalProfile, predOffset, d3
  };

  let tddSum = 0;
  let basalSum = 0;
  let baseBasalSum = 0;
  let bolusSum = 0;
  let carbsSum = 0;
  let proteinSum = 0;
  let fatSum = 0;

  const days = sorteddaystoshow.map(function eachDay (day) {
    const dayData = datastorage[day];
    const basalTotals = basalReport.calculate(day);
    const baseBasalInsulin = basalTotals ? basalTotals.base : NaN;
    const positiveTemps = basalTotals ? basalTotals.positiveTotal : NaN;
    const negativeTemps = basalTotals ? basalTotals.negativeTotal : NaN;
    let bolusInsulin = 0;
    (dayData.treatments || []).forEach(function (t) {
      if (t.insulin) bolusInsulin += t.insulin;
      if (t.relative) bolusInsulin += t.relative;
    });
    const totalBasalInsulin = baseBasalInsulin + positiveTemps + negativeTemps;
    const totalDailyInsulin = bolusInsulin + totalBasalInsulin;

    tddSum += totalDailyInsulin;
    basalSum += totalBasalInsulin;
    baseBasalSum += baseBasalInsulin;
    bolusSum += bolusInsulin;
    carbsSum += dayData.dailyCarbs;
    proteinSum += dayData.dailyProtein;
    fatSum += dayData.dailyFat;

    basalReport.reset();

    return {
      day: day
      , label: premium ? dateFormat(client).longDate(profile.parseInTimezone(day)) : report_plugins.utils.localeDate(day)
      , chart: { data: dayData, options: options, env: env, premium: premium }
      , distribution: options.insulindistribution ? {
          basal: totalBasalInsulin, bolus: bolusInsulin, baseBasal: baseBasalInsulin
          , positiveTemps: positiveTemps, negativeTemps: negativeTemps
          , carbs: dayData.dailyCarbs, protein: dayData.dailyProtein, fat: dayData.dailyFat
          , maxCarbs: options.maxDailyCarbsValue
        } : null
    };
  });

  const tddAverage = tddSum / datastorage.alldays;
  const basalAveragePercent = Math.round((basalSum / datastorage.alldays) / tddAverage * 100);
  const baseBasalAveragePercent = Math.round((baseBasalSum / datastorage.alldays) / tddAverage * 100);
  const bolusAveragePercent = Math.round((bolusSum / datastorage.alldays) / tddAverage * 100);
  const carbsAverage = carbsSum / datastorage.alldays;
  const proteinAverage = proteinSum / datastorage.alldays;
  const fatAverage = fatSum / datastorage.alldays;

  const total = options.insulindistribution ? {
    tddAverage: tddAverage, tddSum: tddSum
    , basalAveragePercent: basalAveragePercent, baseBasalAveragePercent: baseBasalAveragePercent
    , bolusAveragePercent: bolusAveragePercent
    , carbsAverage: carbsAverage, proteinAverage: proteinAverage, fatAverage: fatAverage
  } : null;

  if (viewInstance) {
    viewInstance.setData({days: days, total: total});
  }
};
