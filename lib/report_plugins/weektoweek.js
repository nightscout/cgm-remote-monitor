'use strict';

var moment = window.moment;
var d3 = (global && global.d3) || require('../d3.mjs');
var displaySettings = require('../display-settings');
var glucoseTrace = require('../client/glucose-trace');

var dayColors = [
  'rgb(31, 119, 180)'
  , 'rgb(255, 127, 14)'
  , 'rgb(44, 160, 44)'
  , 'rgb(214, 39, 40)'
  , 'rgb(148, 103, 189)'
  , 'rgb(140, 86, 75)'
  , 'rgb(23, 190, 207)'
];

var weektoweek = {
  name: 'weektoweek'
  , label: 'Week to week'
  , pluginType: 'report'
};

function init (ctx) {

  weektoweek.html = function html (client) {
    var translate = client.translate;
    return '<h2>' + translate('Week to week') + '</h2>' +
      '<b class="daily-report-hint">' + translate('To see this report, press SHOW while in this view') + '</b><br>' +
      '<div class="daily-display-controls">' +
      '&nbsp;' + translate('Size') +
      ' <select id="wrp_size">' +
      '  <option x="800" y="250">800x250px</option>' +
      '  <option x="1000" y="300" selected>1000x300px</option>' +
      '  <option x="1200" y="400">1200x400px</option>' +
      '  <option x="1550" y="600">1550x600px</option>' +
      '  <option x="2400" y="800">2400x800px</option>' +
      '</select>' +
      '<br>' +
      translate('Scale') + ': ' +
      '<label><input type="radio" name="wrp_scale" id="wrp_linear" checked>' +
      translate('Linear') + '</label>' +
      '<label><input type="radio" name="wrp_scale" id="wrp_log">' +
      translate('Logarithmic') + '</label>' +
      '<br>' +
      '</div><div id="weektoweekcharts"></div>';
  };

  weektoweek.prepareHtml = function weektoweekPrepareHtml (weekstoshow) {
    $('#weektoweekcharts').html('');

    var translate = ctx.language.translate;
    var dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

    var legend = '<div class="wtw-legend">';
    dayNames.forEach(function (dayName, idx) {
      legend += '<span class="wtw-legend-item">' +
        '<span class="wtw-legend-dot" style="background:' + dayColors[idx] + '"></span>' +
        translate(dayName) +
        '</span>';
    });
    legend += '</div>';

    $('#weektoweekcharts').append($(legend));

    weekstoshow.forEach(function eachWeek (d) {
      var weekId = d[0] + '-' + d[d.length - 1];
      $('#weektoweekcharts').append($(
        '<table class="daily-report-card">' +
          '<tr>' +
            '<td class="daily-chart-main"><div id="weektoweekchart-' + weekId + '"></div></td>' +
            '<td class="daily-chart-aside"><div id="weektoweekstatchart-' + weekId + '"></div></td>' +
          '</tr>' +
        '</table>'
      ));
    });
  };

  weektoweek.report = function report_weektoweek (datastorage, sorteddaystoshow, options) {
    var Nightscout = window.Nightscout;
    var client = Nightscout.client;
    var translate = client.translate;
    var report_plugins = Nightscout.report_plugins;
    var profile = client.sbx.data.profile;

    var premium = displaySettings.isResponsive(client.settings);
    var padding = premium ? { top: 30, right: 24, bottom: 28, left: 48 } : { top: 15, right: 22, bottom: 30, left: 35 };

    if (!sorteddaystoshow.length) return $('#weektoweekcharts').empty();
    var weekstoshow = [];
    var startDay = profile.parseInTimezone(sorteddaystoshow[0]);

    sorteddaystoshow.forEach(function eachDay (day) {
      var weekNum = Math.abs(profile.parseInTimezone(day).diff(startDay, 'weeks'));

      if (typeof weekstoshow[weekNum] === 'undefined') {
        weekstoshow[weekNum] = [];
      }

      weekstoshow[weekNum].push(day);
    });

    weekstoshow = weekstoshow.map(function orderWeek (week) {
      return week.slice().sort();
    });

    const model = require('../report/basal-adjustments').prepare(profile, datastorage, moment);
    const totals = {};
    const days = {};
    sorteddaystoshow.forEach(day => {
      const data = datastorage[day];
      const complete = +profile.parseInTimezone(day).add(1, 'day') <= Date.now();
      const basal = complete && model.calculate(day);
      let bolus = 0;
      data.treatments.forEach(t => {
        bolus += Number(t.insulin || 0) + Number(t.relative || 0);
      });
      days[day] = {
        bolus, baseBasal: basal ? basal.base : NaN,
        positiveTemps: basal ? basal.positiveTotal : NaN, negativeTemps: basal ? basal.negativeTotal : NaN,
        carbs: data.dailyCarbs, protein: data.dailyProtein, fat: data.dailyFat
      };
      const month = day.slice(0, 7);
      if (!totals[month]) totals[month] = [];
      totals[month].push(day);
    });

    function sum (period) {
      const result = {};
      Object.keys(days[period[0]]).forEach(key => {
        result[key] = period.reduce((total, day) => total + days[day][key], 0);
      });
      result.basal = result.baseBasal + result.positiveTemps + result.negativeTemps;
      return result;
    }

    weektoweek.prepareHtml(weekstoshow);
    const comparison = $('<details class="wtw-comparison">').prependTo('#weektoweekcharts');
    $('<summary>').text(translate('Weekly and monthly totals and daily averages')).appendTo(comparison);
    $('<p>').text(translate('Selected days only. Basal and total insulin require complete days with profile history.')).appendTo(comparison);
    const table = $('<table>').appendTo(comparison);
    const header = $('<tr>').appendTo(table);
    ['Period', 'Days', 'Total insulin (U)', 'Basal (U)', 'Bolus (U)', 'Carbs (g)', 'Protein (g)', 'Fat (g)'].forEach(name => {
      $('<th scope="col">').text(translate(name)).appendTo(header);
    });

    // Avoid carrying five-minute interval summation noise into a half-tenth.
    function format (value) {
      return (Math.round(value * 10 + 1e-9) / 10).toFixed(1);
    }

    function compare (period, label) {
      const values = sum(period);
      const row = $('<tr>').appendTo(table);
      $('<th scope="row">').text(label).appendTo(row);
      $('<td>').text(period.length).appendTo(row);
      [values.basal + values.bolus, values.basal, values.bolus, values.carbs, values.protein, values.fat].forEach(value => {
        $('<td>').text(Number.isFinite(value) && value >= 0 ? format(value) + ' / ' + format(value / period.length) : '—').appendTo(row);
      });
      return values;
    }

    Object.keys(totals).forEach(month => compare(totals[month], month));
    const maxWeeklyCarbs = d3.max(weekstoshow, week => week && sum(week).carbs);
    weekstoshow.forEach(function eachWeek (week) {
      var sgvData = [];
      const weeklyStats = compare(week, week[0] + ' – ' + week[week.length - 1]);
      weeklyStats.maxCarbs = maxWeeklyCarbs;
      weeklyStats.weekly = true;
      // Plot wall time on a fixed axis. Separate the two offsets on a DST
      // change so neither the missing nor the repeated hour gets bridged.
      week.forEach(day => {
        datastorage[day].sgv.forEach(sgv => {
          if (sgv.color === 'transparent' || sgv.color === 'gray' || !Number.isFinite(sgv.sgv)) return;
          const local = profile.applyTimezone(moment(sgv.date));
          const mills = ((local.hours() * 60 + local.minutes()) * 60 + local.seconds()) * 1000 + local.milliseconds();
          sgvData.push({dayKey: day + '/' + local.utcOffset(), mills, color: dayColors[local.day()], sgv: sgv.sgv, type: sgv.type});
        });
      });

      drawChart(week, sgvData, weeklyStats, options);
    });

    function drawChart (week, sgvData, weeklyStats, options) {
      var tickValues
        , charts
        , context
        , xScale2, yScale2
        , xAxis2, yAxis2;

      var weekId = week[0] + '-' + week[week.length - 1];

      tickValues = client.ticks(client, {
        scaleY: options.weekscale === report_plugins.consts.SCALE_LOG ? 'log' : 'linear'
        , targetTop: options.targetHigh
        , targetBottom: options.targetLow
      });

      var chartHost = d3.select('#weektoweekchart-' + weekId).html('');
      if (premium) {
        var header = chartHost.append('div').attr('class', 'daily-chart-header');
        header.append('div').append('h3').text(
          profile.parseInTimezone(week[0]).format('D MMM YYYY') + ' – ' + profile.parseInTimezone(week[week.length - 1]).format('D MMM YYYY')
        );
        header.append('span').attr('class', 'daily-trend-pill').text(translate('Smoothed trend'));
      } else {
        chartHost.append('b').text(
          report_plugins.utils.localeDate(week[0]) +
          '-' +
          report_plugins.utils.localeDate(week[week.length - 1])
        );
        chartHost.append('br');
      }

      charts = chartHost.append('svg').attr('class', 'daily-chart-svg');

      charts.append('rect')
        .attr('width', '100%')
        .attr('height', '100%')
        .attr('fill', '#ffffff');

      context = charts.append('g');

      var dataRange = [0, 86400000];

      xScale2 = d3.scaleLinear()
        .domain(dataRange);

      if (options.weekscale === report_plugins.consts.SCALE_LOG) {
        yScale2 = d3.scaleLog()
          .domain([client.utils.scaleMgdl(36), client.utils.scaleMgdl(420)]);
      } else {
        yScale2 = d3.scaleLinear()
          .domain([client.utils.scaleMgdl(36), client.utils.scaleMgdl(420)]);
      }

      xAxis2 = d3.axisBottom(xScale2).tickSizeOuter(0)
        .tickValues(d3.range(0, 25, premium ? 2 : 1).map(h => h * 3600000))
        .tickFormat(ms => moment.utc(ms).format(client.settings.timeFormat === 24 ? 'HH' : 'ha'));

      yAxis2 = d3.axisLeft(yScale2)
        .tickFormat(client.utils.roundBGForDisplay)
        .tickValues(tickValues);

      var chartWidth = options.weekwidth - padding.left - padding.right;
      var chartHeight = options.weekheight - padding.top - padding.bottom;
      if (premium) chartHeight = Math.max(240, chartHeight);

      var totalHeight = chartHeight + padding.top + padding.bottom;
      charts.attr('width', options.weekwidth)
        .attr('height', premium ? totalHeight : options.weekheight);
      if (premium) {
        charts.attr('viewBox', '0 0 ' + options.weekwidth + ' ' + totalHeight);
      }

      xScale2.range([0, chartWidth]);
      yScale2.range([chartHeight, 0]);

      context.append('rect')
        .attr('x', xScale2(dataRange[0]) + padding.left)
        .attr('y', yScale2(options.targetHigh) + padding.top)
        .attr('width', Math.max(0, xScale2(dataRange[1]) - xScale2(dataRange[0])))
        .attr('height', yScale2(options.targetLow) - yScale2(options.targetHigh))
        .style('fill', premium ? '#e8f7ef' : 'rgba(76,175,80,0.12)')
        .style('print-color-adjust', 'exact')
        .attr('stroke', 'none');

      context.append('g').attr('class', 'x axis');
      context.append('g').attr('class', 'y axis');

      context.select('.y')
        .attr('transform', 'translate(' + padding.left + ',' + padding.top + ')')
        .style('stroke', '#cfd8dc')
        .style('shape-rendering', 'crispEdges')
        .style('fill', 'none')
        .call(yAxis2);

      context.select('.x')
        .attr('transform', 'translate(' + padding.left + ',' + (chartHeight + padding.top) + ')')
        .style('stroke', '#cfd8dc')
        .style('shape-rendering', 'crispEdges')
        .style('fill', 'none')
        .call(xAxis2);

      if (premium) {
        context.select('.x').selectAll('.tick line')
          .attr('y2', -chartHeight)
          .attr('stroke', '#e3ebf3')
          .attr('stroke-dasharray', '2 5');

        context.append('text')
          .attr('class', 'daily-axis-label')
          .attr('x', padding.left)
          .attr('y', 16)
          .text(translate('Glucose') + ' (' + (client.settings.units === 'mmol' ? 'mmol/L' : 'mg/dL') + ')');
      } else {
        context.selectAll('.axis text')
          .style('stroke', 'none')
          .style('fill', '#607d8b');
      }

      tickValues?.forEach(function (n, li) {
        context.append('line')
          .attr('class', 'high-line')
          .attr('x1', xScale2(dataRange[0]) + padding.left)
          .attr('y1', yScale2(tickValues[li]) + padding.top)
          .attr('x2', xScale2(dataRange[1]) + padding.left)
          .attr('y2', yScale2(tickValues[li]) + padding.top)
          .style('stroke-dasharray', '1, 5')
          .attr('stroke', '#eceff1');
      });

      var connectedReadings = new Set();
      var glucoseLine = d3.line()
        .x(function (p) { return xScale2(p.mills) + padding.left; })
        .y(function (p) { return yScale2(p.mgdl) + padding.top; })
        .curve(d3.curveMonotoneX);

      const byDay = {};
      sgvData.forEach(d => {
        if (d.type !== 'sgv') return;
        if (!byDay[d.dayKey]) byDay[d.dayKey] = [];
        byDay[d.dayKey].push({ mills: d.mills, mgdl: d.sgv, color: d.color, reading: d });
      });
      Object.values(byDay).forEach(daySamples => {
        var runs = glucoseTrace.segments(daySamples, client.utils.scaleMgdl(39));
        runs.forEach(function (run) {
          run.points.forEach(function (p) { connectedReadings.add(p.reading); });
          context.append('path').datum(run.points)
            .attr('class', 'daytoday-glucose-line')
            .attr('fill', 'none')
            .attr('stroke', run.points[0].color)
            .attr('stroke-width', premium ? 2 : 1.75)
            .attr('vector-effect', 'non-scaling-stroke')
            .attr('stroke-linecap', 'round')
            .attr('stroke-linejoin', 'round')
            .style('opacity', 0.85)
            .style('pointer-events', 'none')
            .attr('d', glucoseLine(run.points));
        });
      });

      var visibleCircles = sgvData.filter(function (d) {
        return !connectedReadings.has(d);
      });

      var contextCircles = context.selectAll('circle')
        .data(visibleCircles);

      contextCircles.enter().append('circle')
        .attr('cx', function (d) { return xScale2(d.mills) + padding.left; })
        .attr('cy', function (d) { return yScale2(d.sgv) + padding.top; })
        .attr('fill', function (d) { return d.color; })
        .style('opacity', 0.75)
        .attr('stroke-width', function (d) { return d.type === 'mbg' ? 2 : 0; })
        .attr('stroke', 'black')
        .attr('r', function (d) {
          return d.type === 'mbg' ? 4 : 2.5;
        })
        .on('mouseout', hideTooltip);

      contextCircles.exit().remove();

      if (premium) {
        var legend = chartHost.append('div').attr('class', 'daily-chart-legend');
        var legendItems = [
          [translate('Target range') + ' (' + client.utils.roundBGForDisplay(options.targetLow) + '–' + client.utils.roundBGForDisplay(options.targetHigh) + ')', 'target']
        ];
        legend.selectAll('span').data(legendItems).enter().append('span')
          .attr('class', function (item) { return 'daily-legend-' + item[1]; })
          .text(function (item) { return item[0]; });
      }

      var summary = $('<div>').appendTo($('#weektoweekstatchart-' + weekId));
      require('../report/daily-distribution')(summary, weeklyStats, translate, d3);
    }

    function hideTooltip () {
      client.tooltip.style('display', 'none');
    }
  };

  return weektoweek;
}

module.exports = init;