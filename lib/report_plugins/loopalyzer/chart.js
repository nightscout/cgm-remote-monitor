'use strict';

const plainAxis = require('../../report/plain-axis');

const SLOT = 5 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const MARGIN = {left: 40, right: 10, top: 6};
const LEGEND_ROW = 14;

// rect geometry is written with one decimal
function r1 (value) {
  return Math.round(value * 10) / 10;
}

function pad (n) {
  return (n < 10 ? '0' : '') + n;
}

// Colours come from CSS (report.css, report-dark.css): .la-series-<id>, .la-marking-<kind>, .la-grid, .la-legend.
// spec = {
//   label, height, axisStart (Date of 00:00 on the 24 h axis), xLabels (hours under the chart),
//   yMin, yMax (optional; derived from the data otherwise),
//   series: [{id, label, data: [[Date, value]], type: 'bars' | 'line' | 'dots'}],
//   markings: [{kind, x: [Date, Date], y: [from, to]}]  (x or y may be left out: full width / full height)
// }
function draw (host, spec) {
  const d3 = (global && global.d3) || require('../../d3.mjs');
  const root = d3.select(host);
  root.selectAll('*').remove();

  const width = host.clientWidth || 800;
  const height = spec.height;
  const bottom = spec.xLabels ? 22 : 4;
  const innerW = Math.max(r1(width - MARGIN.left - MARGIN.right), 10);
  const innerH = Math.max(r1(height - MARGIN.top - bottom), 10);
  const t0 = spec.axisStart.getTime();

  const finite = [];
  spec.series.forEach(function (series) {
    series.data.forEach(function (point) {
      if (Number.isFinite(point[1])) finite.push(point[1]);
    });
  });
  const bars = spec.series.some(series => series.type === 'bars');
  const extent = d3.extent(finite); // [undefined, undefined] without data
  const dataMin = extent[0] === undefined ? 0 : extent[0];
  const dataMax = extent[1] === undefined ? 1 : extent[1];
  let yMin = typeof spec.yMin === 'number' ? spec.yMin : (bars ? Math.min(0, dataMin) : dataMin);
  let yMax = typeof spec.yMax === 'number' ? spec.yMax : dataMax;
  if (!(yMax > yMin)) yMax = yMin + 1;

  // clamp: markings and bars that exceed the axis are cut at the frame instead of overflowing it
  const x = d3.scaleLinear().domain([t0, t0 + DAY]).range([0, innerW]).clamp(true);
  const y = d3.scaleLinear().domain([yMin, yMax]).range([innerH, 0]).clamp(true);
  if (typeof spec.yMax !== 'number') {
    y.nice(4);
    yMin = y.domain()[0];
    yMax = y.domain()[1];
  }

  const svg = root.append('svg').attr('class', 'loopalyzer-svg')
    .attr('viewBox', '0 0 ' + width + ' ' + height).attr('width', '100%').attr('height', height)
    .attr('role', 'img').attr('aria-label', spec.label);
  const g = svg.append('g').attr('transform', 'translate(' + MARGIN.left + ',' + MARGIN.top + ')');

  // gridlines: every hour, and at the y ticks
  const hours = d3.range(0, 25);
  const yTicks = y.ticks(4);
  const grid = g.append('g').attr('class', 'la-grid');
  grid.selectAll('line.la-vgrid').data(hours).enter().append('line').attr('class', 'la-vgrid')
    .attr('x1', hour => x(t0 + hour * 3600000)).attr('x2', hour => x(t0 + hour * 3600000)).attr('y1', 0).attr('y2', innerH);
  grid.selectAll('line.la-hgrid').data(yTicks).enter().append('line').attr('class', 'la-hgrid')
    .attr('x1', 0).attr('x2', innerW).attr('y1', value => y(value)).attr('y2', value => y(value));

  g.append('rect').attr('class', 'la-frame').attr('width', innerW).attr('height', innerH);

  // markings are drawn below the data
  (spec.markings || []).forEach(function (marking) {
    const xs = marking.x ? [r1(x(marking.x[0].getTime())), r1(x(marking.x[1].getTime()))] : [0, innerW];
    const ys = marking.y ? [r1(y(marking.y[0])), r1(y(marking.y[1]))] : [innerH, 0];
    const cls = 'la-marking la-marking-' + marking.kind;
    if (marking.y && marking.y[0] === marking.y[1]) {
      g.append('line').attr('class', cls).attr('x1', xs[0]).attr('x2', xs[1]).attr('y1', ys[0]).attr('y2', ys[0]);
    } else {
      g.append('rect').attr('class', cls).attr('x', Math.min(xs[0], xs[1])).attr('y', Math.min(ys[0], ys[1]))
        .attr('width', r1(Math.abs(xs[1] - xs[0]))).attr('height', r1(Math.abs(ys[1] - ys[0])));
    }
  });

  spec.series.forEach(function (series) {
    const cls = 'la-series la-series-' + series.id;
    const defined = series.data.filter(point => Number.isFinite(point[1]));
    const layer = g.append('g').attr('class', cls);
    if (series.type === 'bars') {
      // One decimal: both edges of a bar are rounded, so neighbouring bars meet without gaps or overlaps
      const base = r1(y(Math.max(Math.min(0, yMax), yMin)));
      const left = point => r1(x(point[0].getTime()));
      layer.selectAll('rect').data(defined).enter().append('rect')
        .attr('x', left)
        .attr('width', point => Math.max(r1(r1(x(point[0].getTime() + SLOT)) - left(point)), 1))
        .attr('y', point => Math.min(r1(y(point[1])), base))
        .attr('height', point => r1(Math.abs(base - r1(y(point[1])))));
    } else if (series.type === 'dots') {
      layer.selectAll('circle').data(defined).enter().append('circle')
        .attr('cx', point => x(point[0].getTime())).attr('cy', point => y(point[1])).attr('r', 1.2);
    } else {
      // a missing sample leaves a gap in the line
      layer.append('path').attr('class', 'la-line').attr('d', d3.line().digits(1)
        .defined(point => Number.isFinite(point[1]))
        .x(point => x(point[0].getTime())).y(point => y(point[1]))(series.data));
    }
  });

  // y axis; the labels at both ends of the axis are left out
  const yAxis = d3.axisLeft(y).offset(0).tickValues(yTicks).tickSize(0).tickPadding(6)
    .tickFormat(value => (value <= yMin || value >= yMax ? '' : (spec.formatTick ? spec.formatTick(value) : String(Math.round(value * 100) / 100))));
  g.append('g').attr('class', 'la-axis').call(yAxis).call(plainAxis, 'left');
  if (spec.xLabels) {
    const xAxis = d3.axisBottom(x).offset(0).tickValues(d3.range(0, 25, 2).map(hour => t0 + hour * 3600000)).tickSize(0).tickPadding(6)
      .tickFormat(function (mills) {
        const date = new Date(mills);
        return pad(date.getHours()) + ':' + pad(date.getMinutes());
      });
    g.append('g').attr('class', 'la-axis').attr('transform', 'translate(0,' + innerH + ')').call(xAxis).call(plainAxis, 'bottom');
  }

  const labelled = spec.series.filter(series => series.label);
  const legend = g.append('g').attr('class', 'la-legend').attr('transform', 'translate(' + (innerW - 4) + ',10)');
  labelled.forEach(function (series, i) {
    const row = legend.append('g').attr('transform', 'translate(0,' + i * LEGEND_ROW + ')');
    row.append('text').attr('text-anchor', 'end').attr('x', -16).text(series.label);
    row.append('rect').attr('class', 'la-series la-series-' + series.id + ' la-swatch').attr('x', -12).attr('y', -8).attr('width', 10).attr('height', 10);
  });
  return svg;
}

module.exports = {draw};
