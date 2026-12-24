'use strict';

const assert = require('node:assert/strict');
const {createSecureDOM} = require('./fixtures/secure-jsdom');
const globals = require('./fixtures/dom-globals');

describe('Loopalyzer d3 chart', function () {
  let env, state, draw;
  const START = Date.UTC(2026, 0, 1);
  const SLOT = 5 * 60 * 1000;

  beforeEach(function () {
    env = createSecureDOM('<div id="holder"></div>');
    state = globals.installDomGlobals(env);
    draw = require('../lib/report_plugins/loopalyzer/chart').draw;
  });

  afterEach(function () {
    globals.restoreDomGlobals(state);
  });

  function data (fn) {
    return Array.from({length: 288}, (_, i) => [new Date(START + i * SLOT), fn(i)]);
  }

  function render (spec) {
    const host = env.document.getElementById('holder');
    draw(host, Object.assign({label: 'Chart', height: 100, axisStart: new Date(START), markings: []}, spec));
    return host;
  }

  it('draws one bar per defined slot and skips missing values', function () {
    const host = render({series: [{id: 'basals', label: 'Basal', type: 'bars', data: data(i => i < 10 ? 1 : NaN)}]});
    assert.equal(host.querySelectorAll('svg.loopalyzer-svg').length, 1);
    assert.equal(host.querySelectorAll('.la-series-basals rect').length, 10);
    assert.equal(host.querySelector('svg').getAttribute('aria-label'), 'Chart');
  });

  it('breaks the glucose line at a gap', function () {
    const host = render({yMin: 0, yMax: 400, series: [{id: 'glucose', type: 'line', data: data(i => i === 5 ? NaN : 100)}]});
    const path = host.querySelector('.la-series-glucose path').getAttribute('d');
    assert.equal((path.match(/M/g) || []).length, 2);
  });

  it('draws negative bars below the zero line and the zero marking', function () {
    const host = render({
      series: [{id: 'tempBasals', type: 'bars', data: data(i => i === 0 ? -1 : i === 1 ? 1 : 0)}],
      markings: [{kind: 'zero', y: [0, 0]}]
    });
    const bars = host.querySelectorAll('.la-series-tempBasals rect');
    const zero = Number(host.querySelector('line.la-marking-zero').getAttribute('y1'));
    assert.ok(Number(bars[0].getAttribute('y')) >= zero - 1e-9, 'negative bar starts at the zero line');
    assert.ok(Number(bars[1].getAttribute('y')) + Number(bars[1].getAttribute('height')) <= zero + 1e-9, 'positive bar ends at it');
  });

  it('draws markings, a legend entry per series and time labels only on request', function () {
    const spec = {
      series: [{id: 'iobs', label: 'IOB', type: 'bars', data: data(() => 1)}],
      markings: [
        {kind: 'timeshift', x: [new Date(START + 3600000), new Date(START + 7200000)]},
        {kind: 'treatment', x: [new Date(START + 600000), new Date(START + 900000)], y: [0, 2]}
      ]
    };
    let host = render(spec);
    assert.equal(host.querySelectorAll('rect.la-marking-timeshift').length, 1);
    assert.equal(host.querySelectorAll('rect.la-marking-treatment').length, 1);
    assert.equal(host.querySelector('.la-legend text').textContent, 'IOB');
    assert.equal(host.querySelectorAll('.la-axis').length, 1);
    host = render(Object.assign({xLabels: true}, spec));
    assert.equal(host.querySelectorAll('.la-axis').length, 2);
    assert.equal(host.querySelectorAll('svg').length, 1, 'drawing again replaces the previous chart');
  });

  it('draws every rect with at most one decimal in x, y, width and height', function () {
    const host = render({
      series: [{id: 'tempBasals', type: 'bars', data: data(i => Math.sin(i / 7) * 1.37)}],
      markings: [
        {kind: 'range', y: [1.234, 5.678]},
        {kind: 'treatment', x: [new Date(START + 600000), new Date(START + 900000)], y: [0, 1.111]}
      ]
    });
    const rects = Array.from(host.querySelectorAll('svg rect'));
    assert.ok(rects.length > 288);
    rects.forEach(function (rect) {
      for (const name of ['x', 'y', 'width', 'height']) {
        const value = rect.getAttribute(name);
        if (value !== null) assert.match(value, /^-?\d+(\.\d)?$/, name + '=' + value);
      }
    });
  });
});
