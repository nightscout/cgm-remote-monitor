'use strict';
const numberFormat = require('../shared/number-format');

const moment = window.moment;
const times = require('../../times');
const d3 = (global && global.d3) || require('../../d3.mjs');
const plainAxis = require('../shared/plain-axis');
const htmlUtils = require('../../utils/html');
const glucoseTrace = require('../../client/glucose-trace');
const dateFormat = require('../shared/date-format');

// Thin presenter for the Day-to-day report. It computes a plain per-day
// view-model (chart data, options, drawing deps and the insulin-distribution
// values) and pushes it into the Svelte view (daytoday-view.svelte), which owns
// the card grid, the D3 chart hosts and the distribution cards. The view
// instance is set in html() and consumed by report() (REPORTS-concept_DE.md,
// Abschnitt 4.2 / 9.6).

let viewInstance = null;

const dayToDay = {
  name: 'daytoday'
  , id: 'daytoday'
  , order: 2
  , label: 'Day to day'
  , pluginType: 'report'
  , lazy: true
};

function init () {
  return dayToDay;
}

module.exports = init;

dayToDay.html = function html (client) {
  const mountSvelte = require('../../report/svelte-mount');
  const DayToDayView = require('./view.svelte').default;
  const translate = client.translate;
  const formatted = numberFormat(client);

  // The view (daytoday-view.svelte) owns all DOM: the static "Display" option
  // panel, the #daytodaycharts card grid and the summary cards. The presenter
  // only mounts it and later pushes the per-day view-model via report().
  const viewNode = mountSvelte(DayToDayView, {
    translate: translate
    , fixed: formatted.fixed
    , rounded: formatted.rounded
  });
  viewInstance = viewNode.svelteInstance;
  return viewNode;
};

dayToDay.report = function report_daytoday (datastorage, sorteddaystoshow, options) {
  const Nightscout = window.Nightscout;
  const client = Nightscout.client;
  const fixed = numberFormat(client).fixed;
  const rounded = numberFormat(client).rounded;
  const translate = client.translate;
  const profile = client.sbx.data.profile;
  const report_plugins = Nightscout.report_plugins;
  const scaledTreatmentBG = report_plugins.utils.scaledTreatmentBG;
  const basalReport = require('../shared/basal-adjustments').prepare(profile, datastorage, moment);
  const basalProfile = basalReport.profile;

  // The option panel lives in the Svelte view and is backed by a shared store;
  // fill the plugin's own render settings from the store, but let an explicit
  // value supplied by the caller (e.g. the test harness passing options
  // straight to report()) take precedence.
  const storeOptions = require('./store').snapshot();
  const consts = report_plugins.consts;
  const fromStore = function (key, fallback) {
    return (options[key] === undefined) ? fallback : options[key];
  };
  options.raw = fromStore('raw', storeOptions.raw);
  options.predictedTruncate = fromStore('predictedTruncate', storeOptions.predictedTruncate);
  options.basal = fromStore('basal', storeOptions.basal);
  options.notes = fromStore('notes', storeOptions.notes);
  options.food = fromStore('food', storeOptions.food);
  options.insulin = fromStore('insulin', storeOptions.insulin);
  options.insulindistribution = fromStore('insulindistribution', storeOptions.insulindistribution);
  options.carbs = fromStore('carbs', storeOptions.carbs);
  // The scale comes from the main view's general settings (client.settings.scaleY),
  // not from a per-report option.
  options.scale = client.settings.scaleY === 'linear' ? consts.SCALE_LINEAR : consts.SCALE_LOG;
  options.width = fromStore('width', storeOptions.width);
  options.height = fromStore('height', storeOptions.height);
  options.bgcheck = fromStore('bgcheck', storeOptions.bgcheck);
  options.othertreatments = fromStore('othertreatments', storeOptions.othertreatments);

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
