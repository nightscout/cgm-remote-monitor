'use strict';

const assert = require('assert');
const trace = require('../../lib/client/glucose-trace');
const d3 = require('../fixtures/d3');
const {createSecureDOM} = require('../fixtures/secure-jsdom');
const {installDomGlobals, restoreDomGlobals} = require('../fixtures/dom-globals');
const makeChart = require('../fixtures/d3-chart');
const readingDots = require('../../lib/client/reading-dots');

const minute = 60000;
function point (time, mgdl, extra) {
  return Object.assign({mills: 1700000000000 + time * minute, mgdl: mgdl || 100, color: 'yellow', type: 'sgv'}, extra);
}

// The latest reading's radius for a chart, from lib/client/reading-dots.js:
// responsive dots are sized by the spacing between readings.
function latestRadius (client, readings) {
  return readingDots.latestRadius({width: client.chart.prevChartWidth, focusRangeMS: client.focusRangeMS,
    intervalMS: readingDots.samplingInterval(client.entries), readings});
}

describe('glucose trace semantics', function () {
  it('breaks at a missing reading for both 1-minute and 5-minute sources', function () {
    [1, 5].forEach(cadence => {
      const runs = trace.segments([0, 1, 2, 4, 5, 6].map(time => point(time * cadence)));
      assert.strictEqual(runs.length, 2);
      assert.strictEqual(runs[0].points.length, 3);
      assert.strictEqual(runs[1].points.length, 3);
    });
  });
  it('does not connect across errors, invalid values, transparent points, or long gaps', function () {
    [point(2, 12), point(2, NaN, {mgdl: NaN}), point(2, 100, {color: 'transparent'})].forEach(bad => {
      const runs = trace.segments([point(0), point(1), bad, point(3), point(4)]);
      assert.strictEqual(runs.length, 2);
    });
    assert.strictEqual(trace.segments([point(0), point(30)]).length, 0);
  });
  it('sorts a copy, keeps exact sample values, and preserves colour transitions', function () {
    const points = [point(2, 160), point(0, 140, {color: 'green'}), point(1, 150, {color: 'green'})];
    const before = JSON.stringify(points);
    const runs = trace.segments(points);
    assert.strictEqual(JSON.stringify(points), before);
    assert.deepStrictEqual(runs.map(run => run.color), ['green', 'yellow']);
    assert.strictEqual(runs[0].points[0], points[1]);
    assert.strictEqual(runs[1].points[1], points[0]);
  });
  it('keeps forecast providers and AR2 cone branches separate, including low predictions', function () {
    const predictions = [];
    ['upper', 'lower'].forEach(branch => [5, 10, 15].forEach(time => {
      predictions.push(point(time, 36, {forecastSeries: branch, info: {type: 'ar2'}}));
    }));
    [5, 10].forEach(time => predictions.push(point(time, 100, {info: {type: 'loop'}})));
    const runs = trace.forecasts(predictions);
    assert.strictEqual(runs.length, 3);
    runs.forEach(run => {
      assert.strictEqual(new Set(run.points.map(p => JSON.stringify([p.info.type, p.forecastSeries]))).size, 1);
    });
  });
});

describe('modern chart integration', function () {
  let env, state, client;
  beforeEach(function () {
    env = createSecureDOM('<!doctype html><html><body></body></html>');
    state = installDomGlobals(env);
    client = makeChart(d3, env.window, 'mmol', {width: 390, theme: 'immersive', readings: 'line'});
    const start = client.now - 30 * minute;
    client.entries = [0, 5, 10, 20, 25, 30].map(time => ({mills: start + time * minute, mgdl: 180 + time, type: 'sgv', color: 'yellow'}));
    client.latestSGV = client.entries[5];
  });
  afterEach(function () { restoreDomGlobals(state); });
  it('draws clipped curves with a visible gap and a latest-reading marker', function () {
    client.settings.showForecast = 'test';
    client.sbx.pluginBase.forecastPoints.test = [{mills: client.now + minute, mgdl: 210, type: 'forecast', color: 'cyan'}];
    client.renderer.addFocusCircles();
    const paths = env.window.document.querySelectorAll('.chart-focus .modern-trace');
    assert.strictEqual(paths.length, 2);
    paths.forEach(p => {
      assert.ok(/C/.test(p.getAttribute('d')), 'curves connect each uninterrupted run');
      assert.ok(!/NaN/.test(p.getAttribute('d')));
    });
    assert.ok(env.window.document.querySelector('.chart-focus .modern-plot').getAttribute('clip-path'));
    const dots = env.window.document.querySelectorAll('.entry-dot');
    assert.strictEqual(dots.length, 6);
    assert.strictEqual(+dots[5].getAttribute('r'), latestRadius(client, 'line'));
    assert.ok(+dots[5].getAttribute('r') >= 4.5, 'the latest reading is never smaller than before');
    assert.strictEqual(+dots[0].getAttribute('r'), 1.3);
    assert.strictEqual(+dots[0].getAttribute('stroke-width'), 12, 'small dots retain their touch targets');
    const forecast = env.window.document.querySelector('.forecast-dot');
    assert.ok(forecast.compareDocumentPosition(dots[5]) & 4, 'latest observation must be above forecast hit targets');
  });
  ['linear', 'log'].forEach(scaleY => ['mmol', 'mg/dl'].forEach(units => {
    it('draws the trace through every reading without overshooting on ' + scaleY + ' scales in ' + units, function () {
      client = makeChart(d3, env.window, units, {width: 900, theme: 'immersive', readings: 'line', scaleY});
      client.entries = [140, 300, 80, 80, 260, 40].map((mgdl, index) => ({
        mills: client.now - (5 - index) * 5 * minute, mgdl, type: 'sgv', color: 'yellow'
      }));
      const original = client.entries.map(p => [p.mills, p.mgdl]);
      client.latestSGV = client.entries[5];
      client.renderer.addFocusCircles();
      client.renderer.addContextCircles();
      ['focus', 'context'].forEach(layer => {
        const path = env.document.querySelector('.chart-' + layer + ' .modern-trace');
        const x = layer === 'focus' ? client.chart.xScale : client.chart.xScale2;
        const y = layer === 'focus' ? client.chart.yScale : client.chart.yScale2;
        const expected = client.entries.map(p => [x(new Date(p.mills)), y(client.sbx.scaleEntry(p))]);
        const commands = Array.from(path.getAttribute('d').matchAll(/([MLC])([^MLCZ]*)/g));
        // One move to the first reading, then one segment ending on each later reading:
        // the stroke passes through every measurement and never skips a low or a high.
        assert.strictEqual(commands[0][1], 'M');
        assert.strictEqual(commands.length, expected.length);
        commands.forEach((command, index) => {
          const end = command[2].split(',').map(Number).slice(-2);
          [0, 1].forEach(axis => assert.ok(Math.abs(end[axis] - expected[index][axis]) < 0.001,
            'segment ' + index + ' ends on its reading'));
        });
        // Between two readings the stroke stays within their values: no invented peak or dip.
        commands.slice(1).forEach((command, index) => {
          const values = command[2].split(',').map(Number);
          const low = Math.min(expected[index][1], expected[index + 1][1]);
          const high = Math.max(expected[index][1], expected[index + 1][1]);
          for (let control = 1; control < values.length; control += 2) {
            assert.ok(values[control] >= low - 0.001 && values[control] <= high + 0.001,
              'segment ' + (index + 1) + ' stays between its readings');
          }
        });
        const dots = env.document.querySelectorAll('.chart-' + layer + ' circle' + (layer === 'focus' ? '.entry-dot' : ''));
        assert.strictEqual(dots.length, client.entries.length);
        dots.forEach((dot, index) => {
          assert.ok(Math.abs(+dot.getAttribute('cx') - expected[index][0]) < 0.001);
          assert.ok(Math.abs(+dot.getAttribute('cy') - expected[index][1]) < 0.001);
        });
      });
      assert.deepStrictEqual(client.entries.map(p => [p.mills, p.mgdl]), original);
      assert.strictEqual(env.document.querySelector('.modern-trace-label').textContent, 'Sensor readings');
    });
  }));
  it('keeps urgent, isolated and latest readings visible while hiding connected sample bumps', function () {
    client.entries[1].color = 'red';
    client.entries[1].range = 'urgent';
    const isolated = {mills: client.now - 90 * minute, mgdl: 150, color: 'yellow', type: 'sgv'};
    client.entries.unshift(isolated);
    client.renderer.addFocusCircles();
    const dots = Array.from(env.document.querySelectorAll('.entry-dot'));
    dots.forEach(dot => {
      const p = dot.__data__;
      const shouldHide = p !== isolated && p.color !== 'red' && p !== client.latestSGV;
      assert.strictEqual(dot.classList.contains('modern-connected-sample'), shouldHide);
    });
  });
  it('curves forecast branches separately and keeps their hit targets', function () {
    client.settings.showForecast = 'test';
    client.sbx.pluginBase.forecastPoints.test = ['upper', 'lower'].flatMap((branch, index) => [0, 5, 10].map(time => ({
      mills: client.now + time * minute, mgdl: 210 + (index ? -time : time), type: 'forecast', color: 'cyan',
      forecastSeries: branch, info: {type: 'ar2'}
    })));
    client.renderer.addFocusCircles();
    const paths = env.document.querySelectorAll('.modern-forecast-line');
    assert.strictEqual(paths.length, 2);
    paths.forEach(path => assert.ok(/C/.test(path.getAttribute('d'))));
    assert.strictEqual(env.document.querySelectorAll('.forecast-dot').length, 6);
    assert.strictEqual(env.document.querySelector('.forecast-dot').getAttribute('fill'), 'transparent');
  });
  ['sgv', 'mbg', 'forecast'].forEach(type => {
    it('emphasizes the hovered ' + type + ' point at its exact coordinates without changing hit targets', function () {
      let selector = '.entry-dot';
      if (type === 'forecast') {
        selector = '.forecast-dot';
        client.settings.showForecast = 'test';
        client.sbx.pluginBase.forecastPoints.test = [{mills: client.now + minute, mgdl: 210, type, color: 'cyan'}];
        client.chart.update(false);
      } else if (type === 'mbg') {
        client.entries.unshift({mills: client.now - minute, mgdl: 140, type, color: 'green', device: 'Meter'});
      }
      client.renderer.addFocusCircles();
      const dot = env.document.querySelector(selector);
      const radius = dot.getAttribute('r');
      const stroke = dot.getAttribute('stroke-width');
      dot.dispatchEvent(new env.window.MouseEvent('mouseover', {bubbles: true, clientX: 50, clientY: 80}));
      const marker = env.document.querySelector('.modern-hover-dot');
      assert.ok(marker);
      assert.strictEqual(marker.getAttribute('cx'), dot.getAttribute('cx'));
      assert.strictEqual(marker.getAttribute('cy'), dot.getAttribute('cy'));
      assert.strictEqual(marker.getAttribute('fill'), dot.__data__.color);
      assert.strictEqual(marker.getAttribute('pointer-events'), 'none');
      assert.ok(+marker.getAttribute('r') >= 5.5);
      assert.strictEqual(dot.getAttribute('r'), radius);
      assert.strictEqual(dot.getAttribute('stroke-width'), stroke);
      assert.ok(client.tooltip.text().includes(String(client.sbx.scaleEntry(dot.__data__))));
      dot.dispatchEvent(new env.window.MouseEvent('mouseout', {bubbles: true}));
      assert.strictEqual(env.document.querySelector('.modern-hover-dot'), null);
      assert.strictEqual(client.tooltip.style('display'), 'none');
      assert.strictEqual(dot.getAttribute('r'), radius);
    });
  });
  it('keeps latest-reading emphasis aligned through redraw and clears it when the source disappears', function () {
    client.renderer.addFocusCircles();
    const latest = latestRadius(client, 'line');
    const dot = Array.from(env.document.querySelectorAll('.entry-dot')).find(dot => +dot.getAttribute('r') === latest);
    dot.dispatchEvent(new env.window.MouseEvent('mouseover', {bubbles: true, clientX: 50, clientY: 80}));
    assert.strictEqual(+env.document.querySelector('.modern-hover-dot').getAttribute('r'), latest + 2);
    client.layout.width = 1200;
    client.chart.update(false);
    client.renderer.addFocusCircles();
    assert.strictEqual(env.document.querySelector('.modern-hover-dot').getAttribute('cx'), dot.getAttribute('cx'));
    // A wider chart spaces the readings further apart, so the latest dot grows.
    assert.strictEqual(+dot.getAttribute('r'), latestRadius(client, 'line'));
    assert.ok(latestRadius(client, 'line') > latest);
    client.entries = [];
    client.renderer.addFocusCircles();
    assert.strictEqual(env.document.querySelector('.modern-hover-dot'), null);
    assert.strictEqual(client.tooltip.style('display'), 'none');
  });
  it('leaves classic point hover styling unchanged', function () {
    client.settings.theme = '2014';
    client.renderer.addFocusCircles();
    const dot = env.document.querySelector('.entry-dot');
    const radius = dot.getAttribute('r');
    dot.dispatchEvent(new env.window.MouseEvent('mouseover', {bubbles: true, clientX: 50, clientY: 80}));
    assert.strictEqual(env.document.querySelector('.modern-hover-dot'), null);
    assert.strictEqual(dot.getAttribute('r'), radius);
    assert.strictEqual(client.tooltip.style('display'), 'block');
  });
  it('selects the same nearest reading at any vertical position and clears on plot exit', function () {
    client.renderer.addFocusCircles();
    const area = env.document.querySelector('.modern-hover-area');
    const reading = env.document.querySelectorAll('.entry-dot')[2];
    const x = +reading.getAttribute('cx');
    [1, client.chart.focusHeight / 2, client.chart.focusHeight - 1].forEach(y => {
      area.dispatchEvent(new env.window.MouseEvent('mousemove', {bubbles: true, clientX: x, clientY: y}));
      const marker = env.document.querySelector('.modern-hover-dot');
      assert.strictEqual(marker.getAttribute('cx'), reading.getAttribute('cx'));
      assert.strictEqual(marker.getAttribute('cy'), reading.getAttribute('cy'));
      assert.strictEqual(+env.document.querySelector('.modern-hover-guide').getAttribute('x1'), x);
      assert.ok(client.tooltip.text().includes('BG: ' + client.sbx.scaleEntry(reading.__data__)));
    });
    client.chart.focus.node().dispatchEvent(new env.window.MouseEvent('mouseleave'));
    assert.strictEqual(env.document.querySelector('.modern-hover-dot'), null);
    assert.strictEqual(env.document.querySelector('.modern-hover-guide'), null);
    assert.strictEqual(client.tooltip.style('display'), 'none');
  });
  it('shows all forecasts at the selected timestamp without using pointer height to choose a branch', function () {
    client.settings.showForecast = 'test';
    client.sbx.pluginBase.forecastPoints.test = ['upper', 'lower'].map((forecastSeries, index) => ({
      mills: client.now + 5 * minute + (index ? 4000 : 2000), forecastMills: client.now + 5 * minute,
      mgdl: index ? 160 : 220, type: 'forecast', color: 'cyan',
      forecastSeries, info: {type: 'ar2'}
    }));
    client.chart.update(false);
    client.renderer.addFocusCircles();
    const dots = env.document.querySelectorAll('.forecast-dot');
    const area = env.document.querySelector('.modern-hover-area');
    [1, client.chart.focusHeight - 1].forEach(y => {
      area.dispatchEvent(new env.window.MouseEvent('mousemove', {
        bubbles: true, clientX: +dots[0].getAttribute('cx') - 0.1, clientY: y
      }));
      assert.strictEqual(env.document.querySelectorAll('.modern-hover-dot').length, 2);
      assert.ok(client.tooltip.text().includes('AR2 Upper'));
      assert.ok(client.tooltip.text().includes('AR2 Lower'));
      dots.forEach(dot => assert.ok(client.tooltip.text().includes(String(client.sbx.scaleEntry(dot.__data__)))));
    });
  });
  it('shows every forecast type on direct hover, including series with different base timestamps', function () {
    client.settings.showForecast = 'test';
    client.sbx.pluginBase.forecastPoints.test = ['COB', 'IOB', 'UAM'].flatMap((forecastType, series) => [0, 5, 10].map(time => ({
      mills: client.now + (time + 1) * minute + series * 3000,
      forecastMills: client.now + (time + 1) * minute,
      mgdl: 200 + time + series, type: 'forecast', color: 'cyan', forecastType, info: {type: 'openaps'}
    }))).concat(['upper', 'lower'].flatMap((forecastSeries, branch) => [0, 5, 10].map(time => ({
      mills: client.now + time * minute + (branch ? 4000 : 2000), forecastMills: client.now + time * minute,
      mgdl: 210 + time - branch, type: 'forecast', color: 'blue', forecastSeries, info: {type: 'ar2'}
    }))));
    client.chart.update(false);
    client.renderer.addFocusCircles();
    const point = Array.from(env.document.querySelectorAll('.forecast-dot')).find(p => p.__data__.forecastType === 'COB' && p.__data__.forecastMills === client.now + 6 * minute);
    point.dispatchEvent(new env.window.MouseEvent('mouseover', {bubbles: true, clientX: 300, clientY: 100}));
    assert.strictEqual(env.document.querySelectorAll('.modern-hover-dot').length, 5);
    ['COB', 'IOB', 'UAM', 'AR2 Upper', 'AR2 Lower'].forEach(label => assert.ok(client.tooltip.text().includes(label)));
    assert.strictEqual(client.tooltip.node().querySelectorAll('.modern-tooltip-row').length, 5);
    assert.strictEqual(client.tooltip.node().querySelector('.modern-tooltip-heading').textContent, 'Glucose · mmol/L');
    const selected = Array.from(env.document.querySelectorAll('.modern-hover-dot')).map(p => p.__data__);
    assert.ok(selected.every(p => Math.abs((p.forecastMills || p.mills) - (client.now + 6 * minute)) <= 2.5 * minute));
    const originalText = client.tooltip.text();
    client.sbx.pluginBase.forecastPoints.test.forEach(p => { p.mgdl += 18; });
    client.renderer.addFocusCircles();
    assert.notStrictEqual(client.tooltip.text(), originalText);
    assert.strictEqual(env.document.querySelectorAll('.modern-hover-dot').length, 5);
  });
  it('keeps shared forecast labels inert and tooltips within the viewport', function () {
    client.settings.showForecast = 'test';
    client.sbx.pluginBase.forecastPoints.test = [{
      mills: client.now + minute, mgdl: 200, type: 'forecast', color: 'cyan',
      forecastSeries: '<img src=x onerror=alert(1)>', info: {type: 'ar2'}
    }];
    client.chart.update(false);
    client.renderer.addFocusCircles();
    client.tooltip.node().getBoundingClientRect = () => ({width: 200, height: 150});
    Object.defineProperty(env.document.documentElement, 'clientWidth', {value: 390, configurable: true});
    Object.defineProperty(env.document.documentElement, 'clientHeight', {value: 600, configurable: true});
    const point = env.document.querySelector('.forecast-dot');
    const area = env.document.querySelector('.modern-hover-area');
    area.dispatchEvent(new env.window.MouseEvent('mousemove', {bubbles: true,
      clientX: +point.getAttribute('cx') - 0.1, clientY: client.chart.focusHeight - 1
    }));
    assert.strictEqual(client.tooltip.node().querySelector('img'), null);
    assert.ok(client.tooltip.text().includes('<img src=x onerror=alert(1)>'));
    assert.ok(parseFloat(client.tooltip.style('left')) >= 8);
    assert.ok(parseFloat(client.tooltip.style('left')) + 200 <= 382);
    assert.ok(parseFloat(client.tooltip.style('top')) >= 8);
    assert.ok(parseFloat(client.tooltip.style('top')) + 150 <= 592);
  });
  it('preserves treatment controls and suppresses column inspection during dragging', function () {
    client.renderer.addFocusCircles();
    const area = env.document.querySelector('.modern-hover-area');
    const reading = env.document.querySelector('.entry-dot');
    const x = +reading.getAttribute('cx');
    area.dispatchEvent(new env.window.MouseEvent('mousemove', {bubbles: true, clientX: x, clientY: 100}));
    assert.ok(env.document.querySelector('.modern-hover-dot'));
    const treatment = client.chart.focus.append('rect').attr('class', 'draggable-treatment').node();
    client.tooltip.text('Treatment detail');
    treatment.dispatchEvent(new env.window.MouseEvent('mousemove', {bubbles: true, clientX: x, clientY: 100}));
    assert.strictEqual(client.tooltip.text(), 'Treatment detail');
    assert.strictEqual(env.document.querySelector('.modern-hover-dot'), null);
    let clicked = 0;
    treatment.addEventListener('click', () => { clicked++; });
    treatment.dispatchEvent(new env.window.MouseEvent('click', {bubbles: true}));
    assert.strictEqual(clicked, 1);
    area.dispatchEvent(new env.window.MouseEvent('mousemove', {bubbles: true, clientX: x, clientY: 100, buttons: 1}));
    assert.strictEqual(env.document.querySelector('.modern-hover-dot'), null);
    assert.strictEqual(client.chart.focus.node().firstChild, area);
  });
  it('ignores invalid readings and clears inspection when there are no samples', function () {
    client.entries[0].mgdl = NaN;
    client.renderer.addFocusCircles();
    const area = env.document.querySelector('.modern-hover-area');
    const invalid = env.document.querySelector('.entry-dot');
    area.dispatchEvent(new env.window.MouseEvent('mousemove', {bubbles: true,
      clientX: +invalid.getAttribute('cx'), clientY: 100
    }));
    assert.ok(client.tooltip.text().includes('BG: ' + client.sbx.scaleEntry(client.entries[1])));
    client.entries = [];
    client.renderer.addFocusCircles();
    area.dispatchEvent(new env.window.MouseEvent('mousemove', {bubbles: true, clientX: 100, clientY: 100}));
    assert.strictEqual(env.document.querySelector('.modern-hover-dot'), null);
    assert.strictEqual(client.tooltip.style('display'), 'none');
  });
  it('keeps finger-stick points distinct and out of the connected trace', function () {
    client.entries.push({mills: client.now - minute, mgdl: 140, type: 'mbg', color: 'red'});
    client.renderer.addFocusCircles();
    assert.strictEqual(env.window.document.querySelectorAll('.entry-dot').length, 7);
    assert.strictEqual(env.window.document.querySelectorAll('.modern-trace[stroke="red"]').length, 0);
  });
  it('redraws coordinates and brush extent after a resize', function () {
    client.renderer.addFocusCircles();
    const before = env.window.document.querySelector('.modern-trace').getAttribute('d');
    client.layout.width = 1200;
    client.chart.update(false);
    client.renderer.addFocusCircles();
    assert.notStrictEqual(env.window.document.querySelector('.modern-trace').getAttribute('d'), before);
    assert.strictEqual(client.chart.prevChartWidth, 1176);
    assert.strictEqual(client.chart.brush.extent()()[1][0], 1176);
  });
  it('leaves classic rendering dot-only', function () {
    client.settings.theme = '2014';
    // An actual classic page starts without any modern layers.
    env.window.document.querySelectorAll('.modern-lines').forEach(el => el.remove());
    client.renderer.addFocusCircles();
    assert.strictEqual(env.window.document.querySelectorAll('.modern-trace').length, 0);
    assert.strictEqual(+env.window.document.querySelector('.entry-dot').getAttribute('r'), 2);
  });
});

describe('READINGS on the responsive layout', function () {
  let env, state, client;
  function setup (settings) {
    client = makeChart(d3, env.window, 'mg/dl', Object.assign({width: 900, theme: 'immersive'}, settings));
    const start = client.now - 30 * minute;
    client.entries = [0, 5, 10, 20, 25, 30].map(time => ({mills: start + time * minute, mgdl: 180 + time, type: 'sgv', color: 'yellow', range: 'warning'}));
    client.latestSGV = client.entries[5];
    client.renderer.addFocusCircles();
    client.renderer.addContextCircles();
  }
  function count (selector) { return env.document.querySelectorAll(selector).length; }
  beforeEach(function () {
    env = createSecureDOM('<!doctype html><html><body></body></html>');
    state = installDomGlobals(env);
  });
  afterEach(function () { restoreDomGlobals(state); });

  [undefined, 'dots'].forEach(readings => {
    it('draws every reading as a dot and no line with ' + (readings || 'the default'), function () {
      setup({readings});
      assert.strictEqual(count('.modern-trace'), 0);
      assert.strictEqual(count('.modern-connected-sample'), 0, 'no reading is hidden');
      const dots = Array.from(env.document.querySelectorAll('.entry-dot'));
      assert.strictEqual(dots.length, client.entries.length);
      dots.slice(0, 5).forEach(dot => assert.ok(+dot.getAttribute('r') >= 2, 'a full dot, not a line sample'));
    });
  });
  it('draws the line through the readings and hides the connected ones at rest with line', function () {
    setup({readings: 'line'});
    assert.strictEqual(count('.chart-focus .modern-trace'), 2);
    assert.strictEqual(count('.chart-context .modern-trace'), 2);
    assert.ok(count('.entry-dot.modern-connected-sample') > 0);
    assert.strictEqual(+env.document.querySelector('.entry-dot').getAttribute('r'), 1.3);
  });
  it('draws the line and every dot with both', function () {
    setup({readings: 'both'});
    assert.strictEqual(count('.chart-focus .modern-trace'), 2);
    assert.strictEqual(count('.modern-connected-sample'), 0, 'no reading is hidden');
    const full = readingDots.diameter(readingDots.pitch({width: client.chart.prevChartWidth, focusRangeMS: client.focusRangeMS,
      intervalMS: readingDots.samplingInterval(client.entries)})) / 2;
    assert.strictEqual(+env.document.querySelector('.entry-dot').getAttribute('r'), 0.6 * full);
  });
  it('draws the line under reserved as under immersive', function () {
    setup({theme: 'reserved', readings: 'line'});
    assert.strictEqual(count('.chart-focus .modern-trace'), 2);
  });
  ['line', 'both'].forEach(readings => {
    it('draws dots and no line under 2014 with ' + readings, function () {
      setup({theme: '2014', readings});
      assert.strictEqual(count('.modern-trace'), 0);
      assert.strictEqual(count('.modern-connected-sample'), 0, 'no reading is hidden');
      const dots = Array.from(env.document.querySelectorAll('.entry-dot'));
      assert.strictEqual(dots.length, client.entries.length);
      dots.forEach(dot => assert.ok(+dot.getAttribute('r') >= 2, 'a full dot'));
    });
  });
});

describe('urgent reading cue', function () {
  let env, state, client;
  beforeEach(function () {
    env = createSecureDOM('<!doctype html><html><body></body></html>');
    state = installDomGlobals(env);
  });
  afterEach(function () { restoreDomGlobals(state); });
  // The ring is the non-colour cue for urgent: under every theme and palette.
  ['immersive', 'reserved', '2014'].forEach(theme => {
    ['standard', 'blue-orange', 'high-contrast', 'teal-violet'].forEach(palette => {
      it('rings both urgent readings with the ' + palette + ' palette under ' + theme, function () {
        client = makeChart(d3, env.window, 'mg/dl', {width: 900, theme, palette});
        const start = client.now - 20 * minute;
        const urgent = theme === 'immersive' ? {standard: 'red', 'blue-orange': '#D55E00', 'high-contrast': '#FF7766', 'teal-violet': '#FF2A1A'}[palette] : 'grey';
        client.entries = [[0, 40, 'urgent'], [5, 120, 'inrange'], [10, 300, 'urgent'], [15, 200, 'warning']].map(([time, mgdl, range]) =>
          ({mills: start + time * minute, mgdl, type: 'sgv', range, color: range === 'urgent' ? urgent : 'grey'}));
        client.latestSGV = client.entries[3];
        client.renderer.addFocusCircles();
        const cues = Array.from(env.document.querySelectorAll('circle.urgent-cue'));
        assert.strictEqual(cues.length, 2);
        cues.forEach(cue => {
          assert.strictEqual(cue.getAttribute('stroke'), urgent, 'the ring adds no colour the reading does not have');
          assert.strictEqual(cue.getAttribute('fill'), 'none', 'the reading stays visible before styles load');
        });
      });
    });
  });
});
