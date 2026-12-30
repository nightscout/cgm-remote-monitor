'use strict';

// Thin presenter for the Week-to-week report. It groups the loaded days into
// weeks, builds a plain per-week view-model (the shifted sample series) and
// pushes it (plus options, the drawing deps and the weekday legend) into the
// Svelte view (weektoweek-view.svelte), which owns the option panel, the card
// grid and every chart. The week's SVG is drawn by weektoweek-chart.svelte,
// with D3 supplying only the scales/ticks and chart-axes.svelte the axes and
// grid (REPORTS-concept_DE.md, Abschnitt 4.2 / 9.4 / 9.6).

let viewInstance = null;

const weekToWeek = {
  name: 'week-to-week'
  , id: 'week-to-week'
  , order: 3
  , label: 'Week to week'
  , pluginType: 'report'
  , lazy: true
};

function init () {
  weekToWeek.html = function html (client) {
    const mountSvelte = require('../../report/svelte-mount');
    const WeekToWeekView = require('./view.svelte').default;
    const translate = client.translate;

    // The view (weektoweek-view.svelte) owns all DOM: the static "Display"
    // option panel and the #weektoweekcharts card grid. The presenter mounts it
    // and later pushes the per-week view-model via report().
    const viewNode = mountSvelte(WeekToWeekView, {translate: translate});
    viewInstance = viewNode.svelteInstance;
    return viewNode;
  };

  weekToWeek.report = function report_weektoweek (datastorage, sorteddaystoshow, options) {
    const Nightscout = window.Nightscout;
    const client = Nightscout.client;
    const report_plugins = Nightscout.report_plugins;
    const profile = client.sbx.data.profile;
    const moment = window.moment;
    const translate = client.translate;

    const consts = report_plugins.consts;

    // The scale comes from the main view's general settings (client.settings.scaleY),
    // not from a per-report option.
    options.weekscale = client.settings.scaleY === 'linear' ? consts.SCALE_LINEAR : consts.SCALE_LOG;

    const tickValues = client.ticks(client, {
      scaleY: options.weekscale === consts.SCALE_LOG ? 'log' : 'linear'
      , targetTop: options.targetHigh
      , targetBottom: options.targetLow
    });

    // Group the shown days into weeks (index 0 = the week of the first day).
    const weekstoshow = [];
    const startDay = profile.parseInTimezone(sorteddaystoshow[0]);
    sorteddaystoshow.forEach(function eachDay (day) {
      const weekNum = Math.abs(profile.parseInTimezone(day).diff(startDay, 'weeks'));
      if (typeof weekstoshow[weekNum] === 'undefined') {
        weekstoshow[weekNum] = [];
      }
      weekstoshow[weekNum].push(day);
    });

    const weeks = weekstoshow.map(function eachWeek (unordered) {
      const week = [...unordered].sort();
      const sgvData = [];
      const weekStart = profile.parseInTimezone(week[0]);

      week.forEach(function eachDay (day) {
        const dayNum = Math.abs(profile.parseInTimezone(day).diff(weekStart, 'days'));

        (datastorage[day].sgv || []).forEach(function eachSgv (sgv) {
          const sgvDate = profile.applyTimezone(moment(sgv.date));
          const sgvWeekday = sgvDate.day();
          sgvData.push({
            'weekday': sgvWeekday
            , 'raw': sgv.color === 'gray'
            , 'date': sgvDate.subtract(dayNum, 'days').toDate()
            , 'filtered': sgv.filtered
            , 'mills': sgv.mills - dayNum * 24 * 60 * 60000
            , 'noise': sgv.noise
            , 'sgv': sgv.sgv
            , 'type': sgv.type
            , 'unfiltered': sgv.unfiltered
            , 'y': sgv.y
          });
        });
      });

      return {
        key: week[0] + '-' + week[week.length - 1]
        , label: report_plugins.utils.localeDate(week[0]) + '-' + report_plugins.utils.localeDate(week[week.length - 1])
        , sgvData: sgvData
      };
    });

    const weekdays = [
      translate('Sunday'), translate('Monday'), translate('Tuesday'), translate('Wednesday')
      , translate('Thursday'), translate('Friday'), translate('Saturday')
    ];

    const env = {
      client: client
      , tickValues: tickValues
      , consts: report_plugins.consts
    };

    const timeFormat = client.settings.timeFormat;

    if (viewInstance) {
      viewInstance.setData({
        weeks: weeks
        , options: options
        , env: env
        , weekdays: weekdays
        , timeFormat: timeFormat
      });
    }
  };

  return weekToWeek;
}

module.exports = init;
