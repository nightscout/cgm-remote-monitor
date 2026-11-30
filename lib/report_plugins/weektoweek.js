'use strict';

var moment = window.moment;
var d3 = (global && global.d3) || require('../d3.mjs');
var times = require('../times');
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
    var styles =
      '<style>' +
      '#weektoweekcharts .daily-distribution { display: flex; flex-direction: column; gap: 12px; }' +
      '#weektoweekcharts .daily-insulin-card, #weektoweekcharts .daily-carbs-card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04); position: relative; }' +
      '#weektoweekcharts .daily-insulin-card h3, #weektoweekcharts .daily-carbs-card h3 { margin: 0 0 2px; font-size: 15px; font-weight: 700; color: #0f172a; }' +
      '#weektoweekcharts .daily-summary-caption { margin: 0 0 12px; font-size: 12px; color: #64748b; }' +
      '#weektoweekcharts .daily-insulin-body { display: flex; align-items: center; gap: 16px; }' +
      '#weektoweekcharts .daily-insulin-ring { width: 112px; height: 112px; flex-shrink: 0; }' +
      '#weektoweekcharts .daily-insulin-total { font-size: 24px; font-weight: 700; fill: #0f172a; }' +
      '#weektoweekcharts .daily-insulin-unit { font-size: 11px; fill: #64748b; }' +
      '#weektoweekcharts .daily-insulin-legend { flex: 1; display: flex; flex-direction: column; gap: 12px; }' +
      '#weektoweekcharts .daily-insulin-key { display: flex; align-items: center; gap: 8px; }' +
      '#weektoweekcharts .daily-summary-swatch { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; }' +
      '#weektoweekcharts .daily-insulin-name { display: flex; flex-direction: column; flex: 1; font-size: 13px; font-weight: 600; color: #1e293b; line-height: 1.25; }' +
      '#weektoweekcharts .daily-insulin-name small { font-size: 11px; font-weight: 400; color: #64748b; }' +
      '#weektoweekcharts .daily-insulin-key strong { font-size: 13px; font-weight: 700; color: #0f172a; }' +
      '#weektoweekcharts .daily-basal-adjustments, #weektoweekcharts .daily-nutrition-details { margin-top: 10px; padding-top: 8px; border-top: 1px solid #f1f5f9; font-size: 12px; color: #475569; }' +
      '#weektoweekcharts .daily-basal-adjustments summary, #weektoweekcharts .daily-nutrition-details summary { cursor: pointer; color: #64748b; font-weight: 500; outline: none; }' +
      '#weektoweekcharts .daily-basal-adjustments dl { display: grid; grid-template-columns: 1fr auto; gap: 4px 8px; margin: 8px 0 0; }' +
      '#weektoweekcharts .daily-basal-adjustments dd { margin: 0; font-weight: 600; color: #0f172a; }' +
      '#weektoweekcharts .daily-carbs-total { position: absolute; top: 14px; right: 16px; font-size: 26px; font-weight: 700; color: #d97706; line-height: 1; }' +
      '#weektoweekcharts .daily-carbs-total span { font-size: 13px; font-weight: 600; }' +
      '#weektoweekcharts .daily-macro-totals { margin: 8px 0 6px; font-size: 12px; color: #475569; }' +
      '#weektoweekcharts .daily-carbs-track { width: 100%; height: 6px; background: #fef3c7; border-radius: 999px; overflow: hidden; margin: 6px 0; }' +
      '#weektoweekcharts .daily-carbs-track span { display: block; height: 100%; background: #d97706; border-radius: 999px; }' +
      '#weektoweekcharts .daily-carbs-comparison { margin: 4px 0 0; font-size: 11px; color: #64748b; }' +
      '</style>';

    var ret =
      styles +
      '<h2>' + translate('Week to week') + '</h2>' +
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
      '</div><div id="weektoweekcharts">' +
      '</div>';
    return ret;
  };

  weektoweek.prepareHtml = function weektoweekPrepareHtml (weekstoshow) {
    $('#weektoweekcharts').html('');

    var translate = ctx.language.translate;
    var dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

    var legend = '<div class="wtw-legend" style="display:flex;flex-wrap:wrap;gap:14px;align-items:center;margin:12px 0 16px;padding:10px 14px;background:#fff;border:1px solid #e2e8f0;border-radius:10px;font-size:13px;color:#334155;">';
    dayNames.forEach(function (dayName, idx) {
      legend += '<span style="display:inline-flex;align-items:center;gap:6px;">' +
        '<span style="width:10px;height:10px;border-radius:50%;background:' + dayColors[idx] + ';display:inline-block;"></span>' +
        translate(dayName) +
        '</span>';
    });
    legend += '</div>';

    $('#weektoweekcharts').append($(legend));

    weekstoshow.forEach(function eachWeek (d) {
      var weekId = d[0] + '-' + d[d.length - 1];
      $('#weektoweekcharts').append($(
        '<table class="daily-report-card" style="width:100%;border-collapse:separate;border-spacing:0;background:#fff;border:1px solid #e2e8f0;border-radius:12px;box-shadow:0 1px 3px rgba(15,23,42,0.06);margin-bottom:20px;overflow:hidden;">' +
          '<tr>' +
            '<td class="daily-chart-main" style="vertical-align:top;padding:18px 20px;border-right:1px solid #e2e8f0;"><div id="weektoweekchart-' + weekId + '"></div></td>' +
            '<td class="daily-chart-aside" style="vertical-align:top;width:300px;min-width:280px;padding:16px;background:#f8fafc;"><div id="weektoweekstatchart-' + weekId + '"></div></td>' +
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

    var premium = client.settings.theme === 'modern';
    var padding = premium ? { top: 30, right: 24, bottom: 28, left: 48 } : { top: 15, right: 22, bottom: 30, left: 35 };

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
      return [...week].sort();
    });

    weektoweek.prepareHtml(weekstoshow);
    profile.loadData(datastorage.profiles);
    profile.updateTreatments(
      datastorage.profileSwitchTreatments,
      datastorage.tempbasalTreatments,
      datastorage.combobolusTreatments
    );

    var maxWeeklyCarbs = 0;
    weekstoshow.forEach(function eachCandidateWeek (candidateWeek) {
      var weekCarbs = candidateWeek.reduce(function sumCarbs (sum, day) {
        return sum + Number(datastorage[day].dailyCarbs || 0);
      }, 0);
      maxWeeklyCarbs = Math.max(maxWeeklyCarbs, weekCarbs);
    });

    weekstoshow.forEach(function eachWeek (week) {
      var sgvData = [];
      var weeklyStats = {
        bolusInsulin: 0,
        baseBasalInsulin: 0,
        positiveTemps: 0,
        negativeTemps: 0,
        carbs: 0,
        protein: 0,
        fat: 0
      };
      var weekStart = profile.parseInTimezone(week[0]);

      week.forEach(function eachDay (day) {
        var dayNum = Math.abs(profile.parseInTimezone(day).diff(weekStart, 'days'));
        var dayData = datastorage[day];

        weeklyStats.carbs += Number(dayData.dailyCarbs || 0);
        weeklyStats.protein += Number(dayData.dailyProtein || 0);
        weeklyStats.fat += Number(dayData.dailyFat || 0);

        dayData.treatments.forEach(function addBolus (treatment) {
          if (treatment.insulin) {
            weeklyStats.bolusInsulin += Number(treatment.insulin);
          }
          if (treatment.relative) {
            weeklyStats.bolusInsulin += Number(treatment.relative);
          }
        });

        var from = profile.parseInTimezone(day);
        var to = moment(from.clone()).add(1, 'days');
        var basalTimes = profile.getBasalRenderTimes(
          from.valueOf(),
          to.valueOf(),
          times.mins(5).msecs
        );

        basalTimes.forEach(function addBasal (date, index) {
          var nextDate = index + 1 < basalTimes.length ? basalTimes[index + 1] : to.valueOf();
          var durationHours = Math.max(0, Math.min(nextDate, to.valueOf()) - date) / times.hour().msecs;
          var basalValue = profile.getTempBasal(date);
          var tempPart = (basalValue.tempbasal - basalValue.basal) * durationHours;

          weeklyStats.baseBasalInsulin += basalValue.basal * durationHours;
          if (tempPart > 0) weeklyStats.positiveTemps += tempPart;
          if (tempPart < 0) weeklyStats.negativeTemps += tempPart;
        });

        datastorage[day].sgv.forEach(function eachSgv (sgv) {
          var sgvDate = profile.applyTimezone(moment(sgv.date));
          var sgvWeekday = sgvDate.day();
          var sgvColor = sgv.color === 'transparent' ? 'transparent' : (sgv.color === 'gray' ? 'gray' : dayColors[sgvWeekday]);
          var shiftedDate = sgvDate.subtract(dayNum, 'days').toDate();

          sgvData.push({
            'color': sgvColor
            , 'dayKey': day
            , 'dayColor': dayColors[sgvWeekday]
            , 'date': shiftedDate
            , 'filtered': sgv.filtered
            , 'mills': +shiftedDate
            , 'noise': sgv.noise
            , 'sgv': sgv.sgv
            , 'type': sgv.type
            , 'unfiltered': sgv.unfiltered
            , 'y': sgv.y
          });
        });
      });

      drawChart(week, sgvData, weeklyStats, options);
    });

    function timeTicks (n, i) {
      var t12 = [
        '12am', '', '2am', '', '4am', '', '6am', '', '8am', '', '10am', '',
        '12pm', '', '2pm', '', '4pm', '', '6pm', '', '8pm', '', '10pm', '', '12am'
      ];
      if (Nightscout.client.settings.timeFormat === 24) {
        return ('00' + i).slice(-2);
      } else {
        return t12[i];
      }
    }

    function drawChart (week, sgvData, weeklyStats, options) {
      var tickValues
        , charts
        , context
        , xScale2, yScale2
        , xAxis2, yAxis2
        , dateFn = function (d) { return new Date(d.date); };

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

      var dataRange = d3.extent(sgvData, dateFn);

      xScale2 = d3.scaleTime()
        .domain(dataRange);

      if (options.weekscale === report_plugins.consts.SCALE_LOG) {
        yScale2 = d3.scaleLog()
          .domain([client.utils.scaleMgdl(36), client.utils.scaleMgdl(420)]);
      } else {
        yScale2 = d3.scaleLinear()
          .domain([client.utils.scaleMgdl(36), client.utils.scaleMgdl(420)]);
      }

      xAxis2 = d3.axisBottom(xScale2)
        .tickFormat(timeTicks)
        .ticks(24);

      if (premium) {
        xAxis2.tickFormat(function (date) {
          return profile.applyTimezone(moment(date)).format(client.settings.timeFormat === 24 ? 'HH:mm' : 'ha');
        }).ticks(d3.timeHour.every(2)).tickSizeOuter(0);
      }

      yAxis2 = d3.axisLeft(yScale2)
        .tickFormat(d3.format('d'))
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

      // add target BG rect
      context.append('rect')
        .attr('x', xScale2(dataRange[0]) + padding.left)
        .attr('y', yScale2(options.targetHigh) + padding.top)
        .attr('width', Math.max(0, xScale2(dataRange[1]) - xScale2(dataRange[0])))
        .attr('height', yScale2(options.targetLow) - yScale2(options.targetHigh))
        .style('fill', premium ? '#e8f7ef' : 'rgba(76,175,80,0.12)')
        .style('print-color-adjust', 'exact')
        .attr('stroke', 'none');

      // create the x axis container
      context.append('g')
        .attr('class', 'x axis');

      // create the y axis container
      context.append('g')
        .attr('class', 'y axis');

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

      // Courbes lissées par jour de la semaine
      var connectedReadings = new Set();
      var glucoseLine = d3.line()
        .x(function (p) { return xScale2(p.mills) + padding.left; })
        .y(function (p) { return yScale2(p.mgdl) + padding.top; })
        .curve(d3.curveBasis);

      week.forEach(function (dayKey) {
        var daySamples = sgvData.filter(function (d) {
          return d.dayKey === dayKey && d.type === 'sgv' && d.color !== 'transparent' && Number.isFinite(d.sgv);
        }).map(function (d) {
          return { mills: d.mills, mgdl: d.sgv, color: d.dayColor, reading: d };
        });

        var runs = glucoseTrace.segments(daySamples, client.utils.scaleMgdl(39));
        runs.forEach(function (run) {
          run.points.forEach(function (p) { connectedReadings.add(p.reading); });
          context.append('path')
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
        return d.color !== 'transparent' && d.color !== 'gray' && Number.isFinite(d.sgv) && !connectedReadings.has(d);
      });

      var contextCircles = context.selectAll('circle')
        .data(visibleCircles);

      contextCircles.enter().append('circle')
        .attr('cx', function (d) { return xScale2(d.date) + padding.left; })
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

      // Panneau latéral droit (anneau Insuline + carte Glucides modernes)
      var totalBasalInsulin = weeklyStats.baseBasalInsulin +
        weeklyStats.positiveTemps + weeklyStats.negativeTemps;
      var summary = $('<div>').appendTo($('#weektoweekstatchart-' + weekId));

      require('../report/daily-distribution')(summary, {
        basal: totalBasalInsulin,
        bolus: weeklyStats.bolusInsulin,
        baseBasal: weeklyStats.baseBasalInsulin,
        positiveTemps: weeklyStats.positiveTemps,
        negativeTemps: weeklyStats.negativeTemps,
        carbs: weeklyStats.carbs,
        protein: weeklyStats.protein,
        fat: weeklyStats.fat,
        maxCarbs: maxWeeklyCarbs
      }, translate, d3);
    }

    function hideTooltip () {
      client.tooltip.style('display', 'none');
    }
  };

  return weektoweek;
}

module.exports = init;