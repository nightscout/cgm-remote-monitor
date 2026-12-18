'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {once} = require('node:events');
const {withPage} = require('./fixture');
const {buildModules} = require('./modules');

describe('pluginbase in a real browser', function () {
  let server, origin;
  before(async function () {
    const app = fs.readFileSync(path.resolve(__dirname, '../../node_modules/.cache/_ns_cache/public/js/bundle.app.js'));
    const modules = await buildModules();
    server = http.createServer((request, response) => {
      if (request.url === '/bundle.js' || request.url === '/modules.js') {
        response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        response.end(request.url === '/bundle.js' ? app : modules);
      } else if (request.url === '/') {
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.end('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
      } else response.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = 'http://127.0.0.1:' + server.address().port;
  });
  after(async function () {
    if (server) await new Promise(resolve => server.close(resolve));
  });

  async function withPills(run) {
    await withPage(origin, async ({page}) => {
      await page.goto(origin);
      await page.addScriptTag({url: origin + '/bundle.js'});
      await page.addScriptTag({url: origin + '/modules.js'});
      await page.evaluate(() => {
        const $ = window.$;
        const container = $('<div style="width:900px">').appendTo('body');
        const bgStatus = $('<div class="bgStatus">').appendTo(container);
        const major = $('<div class="majorPills">').appendTo(bgStatus);
        const minor = $('<div class="minorPills">').appendTo(bgStatus);
        const status = $('<div class="statusPills">').appendTo(bgStatus);
        const tooltipNode = $('<div class="tooltip" style="position:absolute">').appendTo(container);
        const tooltip = window.d3.select(tooltipNode[0]);
        const fixture = {major, minor, status, bgStatus, tooltipNode, tooltip, renders: 0};
        const style = tooltip.style;
        tooltip.style = function (name, value) {
          if (name === 'display' && value === 'block') fixture.renders++;
          return style.apply(this, arguments);
        };
        // pluginbase titles a pill that has no tooltip with its translated label;
        // a test may replace fixture.translate.
        fixture.translate = value => value;
        fixture.base = window.NightscoutTestModules.pluginbase(major, minor, status, bgStatus, tooltip, null, value => fixture.translate(value));
        fixture.mouse = (pill, type) => pill[0].dispatchEvent(new MouseEvent(type, {
          bubbles: true, cancelable: true, view: window, clientX: 10, clientY: 20
        }));
        window.pillFixture = fixture;
      });
      await run(page);
    });
  }

  it('updatePillText creates a pill in the matching container', async function () {
    await withPills(async page => {
      const result = await page.evaluate(() => {
        const {base, major} = window.pillFixture;
        base.updatePillText({name: 'fake', label: 'Insulin-on-Board', pluginType: 'pill-major'}, {
          value: '123', label: 'TEST', info: [{label: 'Label', value: 'Value'}]
        });
        return {containers: major.length, pills: major.find('span.pill.fake').length, value: major.find('span.pill.fake em').text()};
      });
      assert.deepEqual(result, {containers: 1, pills: 1, value: '123'});
    });
  });

  it('dates device IOB relative to the view time, without dating a treatment estimate', async function () {
    await withPills(async page => {
      const result = await page.evaluate(() => {
        const f = window.pillFixture;
        const ctx = {moment: window.moment, language: {translate: (key, opts) =>
          opts ? key.replace('%1', opts.params[0]) : key}};
        const iob = window.NightscoutTestModules.iob(ctx);
        const time = Date.now();
        const render = (prop, inRetroMode) => {
          iob.updateVisualisation({pluginBase: f.base, time, data: {inRetroMode},
            properties: {iob: prop}, roundInsulinForDisplayFormat: Number});
          const pill = f.major.find('.pill.iob');
          f.mouse(pill, 'mouseover');
          return [pill.find('em').text(), f.tooltipNode.text()];
        };
        const timestamp = time - 180000;
        const status = {mills: time, loop: {iob: {iob: 0, timestamp}}};
        const prop = iob.calcTotal([], [status], null, time);
        return [render(prop, false), render(prop, true), window.moment(timestamp).format('LT'),
          render({display: '1.5', source: 'Care Portal'}, false)];
      });
      assert.deepEqual(result[0], ['0U', 'Source LoopTime 3m ago']);
      assert.deepEqual(result[1], ['0U', 'Source LoopTime ' + result[2]]);
      assert.deepEqual(result[3], ['1.5U', 'Source Care Portal']);
    });
  });

  it('replaces stale device IOB with unavailable after a note and keeps a current zero', async function unavailableIob () {
    await withPills(async function inspectPill (page) {
      const result = await page.evaluate(function renderIob () {
        const f = window.pillFixture;
        const ctx = {moment: window.moment, language: {translate: key => key}};
        const iob = window.NightscoutTestModules.iob(ctx);
        const time = Date.now();
        const note = {mills: time, eventType: 'Note'};
        function status (minutesAgo, value) {
          return {
            mills: time
            , openaps: {iob: {iob: value, time: new Date(time - minutesAgo * 60000).toISOString()}}
          };
        }
        function render (treatments, deviceStatus) {
          const value = iob.calcTotal(treatments, [deviceStatus], null, time);
          iob.updateVisualisation({pluginBase: f.base, time, data: {}
            , properties: {iob: value}, roundInsulinForDisplayFormat: String});
          return f.major.find('.pill.iob em').text();
        }
        const current = render([], status(1, 1.25));
        const pill = f.major.find('.pill.iob');
        f.mouse(pill, 'mouseover');
        const unavailable = render([note], status(31, 1.25));
        const tooltipHidden = f.tooltipNode.css('display') === 'none';
        const zero = render([note], status(0, 0));
        return {current, unavailable, tooltipHidden, zero};
      });
      assert.deepEqual(result, {current: '1.25U', unavailable: '---U', tooltipHidden: true, zero: '0U'});
    });
  });

  it('clears stale COB, restores zero and refreshes the open source tooltip', async function () {
    await withPills(async page => {
      const result = await page.evaluate(() => {
        const f = window.pillFixture;
        const ctx = {moment: window.moment, language: {translate: (key, opts) =>
          opts ? key.replace('%1', opts.params[0]) : key}};
        const cob = window.NightscoutTestModules.cob(ctx);
        const time = Date.now();
        const status = {mills: time, device: 'Test', loop: {cob: {cob: 12, timestamp: time - 120000}}};
        const render = now => cob.updateVisualisation({pluginBase: f.base, time: now, data: {},
          properties: {cob: cob.cobTotal([], [status], null, now)}});
        render(time);
        const pill = f.minor.find('.pill.cob');
        f.mouse(pill, 'mouseover');
        const initial = [pill.find('em').text(), f.tooltipNode.text()];
        render(time + 9 * 60000);
        const expired = [pill.hasClass('hidden'), pill.find('em').text(), f.tooltipNode.css('display')];
        status.mills = status.loop.cob.timestamp = time + 10 * 60000;
        status.loop.cob.cob = 0;
        render(status.mills);
        f.mouse(pill, 'mouseover');
        const restored = [pill.hasClass('hidden'), pill.find('em').text()];
        status.openaps = {suggested: {COB: 3}};
        render(status.mills);
        return {initial, expired, restored, updated: f.tooltipNode.text()};
      });
      assert.equal(result.initial[0], '12g');
      assert.match(result.initial[1], /Loop.*2m ago/);
      assert.deepEqual(result.expired, [true, '', 'none']);
      assert.deepEqual(result.restored, [false, '0g']);
      assert.match(result.updated, /OpenAPS/);
      assert.doesNotMatch(result.updated, /Loop/);
    });
  });

  it('renders tooltip labels and values as text inside owned markup', async function () {
    await withPills(async page => {
      const result = await page.evaluate(() => {
        const {base, major, mouse, tooltipNode} = window.pillFixture;
        base.updatePillText({name: 'fake', pluginType: 'pill-major'}, {
          value: '123', label: 'TEST', info: [
            {label: '<img src=x onerror="window.injected=true">Label', value: '<script>window.injected=true</script>Value'},
            {label: 'Encoded &amp; label', value: 'Fish &amp; Chips &lt; 70'}
          ]
        });
        mouse(major.find('span.pill.fake'), 'mouseover');
        return {
          labels: tooltipNode.find('strong').map(function () {return this.textContent;}).get(),
          breaks: tooltipNode.find('br').length, unsafe: tooltipNode.find('img,script').length,
          firstValue: tooltipNode[0].childNodes[1].textContent, lastValue: tooltipNode[0].lastChild.textContent,
          injected: window.injected
        };
      });
      assert.deepEqual(result.labels, ['<img src=x onerror="window.injected=true">Label', 'Encoded & label']);
      assert.equal(result.breaks, 1);
      assert.equal(result.unsafe, 0);
      assert.equal(result.firstValue, ' <script>window.injected=true</script>Value');
      assert.equal(result.lastValue, ' Fish & Chips < 70');
      assert.equal(result.injected, undefined);
    });
  });

  it('keeps one handler per event and only the latest tooltip data after repeated updates', async function () {
    await withPills(async page => {
      await page.evaluate(() => {
        const f = window.pillFixture, plugin = {name: 'repeat', pluginType: 'pill-major'};
        f.plugin = plugin;
        f.foreignOver = f.foreignOut = 0;
        f.base.updatePillText(plugin, {info: [{label: 'Update', value: 0}]});
        f.pill = f.major.find('.repeat');
        f.pill.on('mouseover.anotherPlugin', () => f.foreignOver++);
        f.pill.on('mouseout.anotherPlugin', () => f.foreignOut++);
      });
      for (const count of [1, 2, 100]) {
        const result = await page.evaluate(count => {
          const f = window.pillFixture;
          for (let i = 1; i <= count; i++) f.base.updatePillText(f.plugin, {info: [{label: 'Update', value: i}]});
          const events = window.$._data(f.pill[0], 'events'), previous = f.renders;
          f.mouse(f.pill, 'mouseover');
          const result = {renders: f.renders - previous, over: events.mouseover.length, out: events.mouseout.length,
            text: f.tooltipNode.text(), visible: f.tooltipNode.css('display')};
          f.mouse(f.pill, 'mouseout');
          result.hidden = f.tooltipNode.css('display');
          return result;
        }, count);
        assert.deepEqual(result, {renders: 1, over: 2, out: 2, text: 'Update ' + count, visible: 'block', hidden: 'none'});
      }
      assert.deepEqual(await page.evaluate(() => [window.pillFixture.foreignOver, window.pillFixture.foreignOut]), [3, 3]);
      const removed = await page.evaluate(() => {
        const f = window.pillFixture;
        f.mouse(f.pill, 'mouseover');
        f.base.updatePillText(f.plugin, {});
        const result = {display: f.tooltipNode.css('display'), owned: Object.values(window.$._data(f.pill[0], 'events')).flat().filter(handler => handler.namespace === 'pillTooltip').length};
        const previous = f.renders;
        f.mouse(f.pill, 'mouseover');
        f.mouse(f.pill, 'mouseout');
        return {...result, renders: f.renders - previous, foreign: [f.foreignOver, f.foreignOut]};
      });
      assert.deepEqual(removed, {display: 'none', owned: 0, renders: 0, foreign: [5, 4]});
      const restored = await page.evaluate(() => {
        const f = window.pillFixture;
        f.base.updatePillText(f.plugin, {info: [{label: 'New', value: 'current'}]});
        f.mouse(f.pill, 'mouseover');
        const text = f.tooltipNode.text(), node = f.pill[0];
        f.pill.remove();
        return {text, events: window.$._data(node, 'events')};
      });
      assert.equal(restored.text, 'New current');
      assert.equal(restored.events, undefined);
    });
  });

  it('does not hide another pill tooltip when an inactive pill loses its info', async function () {
    await withPills(async page => {
      const result = await page.evaluate(() => {
        const {base, minor, mouse, tooltipNode} = window.pillFixture;
        const first = {name: 'first'}, second = {name: 'second'};
        base.updatePillText(first, {info: [{label: 'First', value: 1}]});
        base.updatePillText(second, {info: [{label: 'Second', value: 2}]});
        mouse(minor.find('.second'), 'mouseover');
        base.updatePillText(first, {info: []});
        return {display: tooltipNode.css('display'), text: tooltipNode.text()};
      });
      assert.deepEqual(result, {display: 'block', text: 'Second 2'});
    });
  });
  it('titles a pill with its translated plugin label so the acronym is explained', async function () {
    await withPills(async page => {
      const title = await page.evaluate(() => {
        const f = window.pillFixture;
        f.translate = text => text === 'Insulin Age' ? 'Insulinalter' : text;
        f.base.updatePillText({name: 'iage', label: 'Insulin Age', pluginType: 'pill-minor'}, {value: '3d1h', label: 'IAGE'});
        return f.minor.find('span.pill.iage').attr('title');
      });
      assert.equal(title, 'Insulinalter');
    });
  });

  it('does not also set a title when the pill has its own tooltip', async function () {
    await withPills(async page => {
      const title = await page.evaluate(() => {
        const f = window.pillFixture;
        f.base.updatePillText({name: 'iob', label: 'Insulin-on-Board', pluginType: 'pill-major'}, {
          value: '2.5U', label: 'IOB', info: [{label: 'Source', value: 'care portal'}]
        });
        return f.major.find('span.pill.iob').attr('title');
      });
      assert.equal(title, undefined);
    });
  });

  it('falls back to the plugin name when a plugin carries no label', async function () {
    await withPills(async page => {
      const title = await page.evaluate(() => {
        const f = window.pillFixture;
        f.base.updatePillText({name: 'fake', pluginType: 'pill-major'}, {value: '1', label: 'X'});
        return f.major.find('span.pill.fake').attr('title');
      });
      assert.equal(title, 'fake');
    });
  });

  it('switches between a native title and the custom tooltip as pill data changes', async function () {
    await withPills(async page => {
      const result = await page.evaluate(() => {
        const f = window.pillFixture, plugin = {name: 'delta', label: 'BG Delta', pluginType: 'pill-major'};
        const steps = [];
        f.base.updatePillText(plugin, {label: 'mg/dl', value: 5});
        const pill = f.major.find('.delta');
        steps.push({title: pill.attr('title')});
        f.base.updatePillText(plugin, {label: 'mg/dl', value: 5, info: [{label: 'Device', value: 'CGM'}]});
        f.mouse(pill, 'mouseover');
        steps.push({title: pill.attr('title'), text: f.tooltipNode.text(), display: f.tooltipNode.css('display')});
        f.mouse(pill, 'mouseout');
        f.base.updatePillText(plugin, {label: 'mg/dl', value: 6});
        f.mouse(pill, 'mouseover');
        steps.push({title: pill.attr('title'), display: f.tooltipNode.css('display')});
        return steps;
      });
      assert.deepEqual(result, [
        {title: 'BG Delta'},
        {title: undefined, text: 'Device CGM', display: 'block'},
        {title: 'BG Delta', display: 'none'}
      ]);
    });
  });
});
