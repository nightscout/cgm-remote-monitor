'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {once} = require('node:events');
const {withPage, serveFontAsset} = require('./fixture');
const {buildModules} = require('./modules');
const clinicalFields = require('../../lib/server/clinical-fields');
const writeValidation = require('../../lib/server/write-validation');

// The socket's dbAdd of a treatment as the server answers it: the clinical
// field rule first (lib/server/socket-write-handlers.js), refused in the
// item's slot, else the record with a new _id.
let added = 0;
function serverDbAdd(payload) {
  const doc = JSON.parse(JSON.stringify(payload.data));
  const problems = clinicalFields.normalize(doc, payload.collection);
  if (problems.length) return [JSON.parse(JSON.stringify(writeValidation.refusal(doc, problems, 'record')))];
  return [Object.assign(doc, {_id: 'added-' + (++added)})];
}

describe('D3 chart interaction compatibility in a real browser', function () {
  let server, origin;
  before(async function () {
    const app = fs.readFileSync(path.resolve(__dirname, '../../node_modules/.cache/_ns_cache/public/js/bundle.app.js'));
    const modules = await buildModules();
    // Production loads this stylesheet outside webpack, including local fonts.
    const css = fs.readFileSync(path.resolve(__dirname, '../../static/css/main.css'), 'utf8');
    server = http.createServer((request, response) => {
      if (serveFontAsset(request, response)) return;
      if (request.url === '/bundle.js' || request.url === '/modules.js') {
        response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        response.end(request.url === '/bundle.js' ? app : modules);
      } else if (request.url === '/main.css') {
        response.setHeader('Content-Type', 'text/css; charset=utf-8');
        response.end(css);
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

  async function withChart(run, units = 'mg/dl', layout) {
    await withPage(origin, async ({page}) => {
      await page.exposeFunction('serverDbAdd', serverDbAdd);
      await page.goto(origin);
      await page.addScriptTag({url: origin + '/bundle.js'});
      await page.addScriptTag({url: origin + '/modules.js'});
      await page.addStyleTag({url: origin + '/main.css'});
      await page.evaluate(({units, layout}) => {
        const d3 = window.d3;
        const client = window.NightscoutTestModules.makeChart(d3, window, units, layout);
        function point(x, y, space) {
          return space ? new DOMPoint(x, y).matrixTransform(space.getScreenCTM()) : {x, y};
        }
        function mouse(target, type, x, y, buttons = 0, space) {
          const p = point(x, y, space);
          target.dispatchEvent(new MouseEvent(type, {bubbles: true, cancelable: true, view: window, clientX: p.x, clientY: p.y, buttons}));
        }
        function treatment(editMode, stored) {
          client.editMode = editMode;
          client.renderer.drawTreatment(Object.assign({_id: 'treatment-1', NSCLIENT_ID: 'old-id', eventType: 'Meal Bolus', mills: client.now - 3600000, mgdl: 100, carbs: 20, insulin: 2}, stored), {scale: 2, showLabels: false, treatments: 1}, 10, {});
          return client.chart.focus.select('.draggable-treatment').node();
        }
        function tooltip() {
          return {text: client.tooltip.text(), display: client.tooltip.style('display'), left: client.tooltip.style('left'), top: client.tooltip.style('top')};
        }
        // Replies as the server's socket gives them, after a round trip. A
        // reply of 'no reply' is an acknowledgement that never came: through
        // socket.timeout(ms) the callback gets an error, as socket.io-client
        // gives it on a timeout or a disconnect.
        const fixture = window.chartFixture = {client, d3, mouse, treatment, tooltip, emitted: [], pending: 0,
          reply: (name, payload) => name === 'dbAdd' ? window.serverDbAdd(payload) : {result: 'success'}};
        const socket = client.socket = {emit(name, payload, callback) {
          fixture.emitted.push([name, payload]);
          if (!callback) return;
          fixture.pending++;
          Promise.resolve(fixture.reply(name, payload)).then(result => {fixture.pending--; callback(result);});
        }, timeout() {
          return {emit: (name, payload, callback) => socket.emit(name, payload, result =>
            result === 'no reply' ? callback(new Error('operation has timed out')) : callback(null, result))};
        }};
      }, {units, layout});
      const geometry = await page.evaluate(() => {
        const {client} = window.chartFixture;
        const rect = document.querySelector('#chartContainer').getBoundingClientRect();
        return {width: rect.width, height: rect.height, focus: client.chart.focusHeight,
          touchListener: typeof client.chart.theBrush.on('touchstart.brush')};
      });
      assert.deepEqual([geometry.width, geometry.height], [layout ? layout.width : 900, 600]);
      assert.equal(geometry.focus, 399);
      assert.equal(geometry.touchListener, 'function');
      await run(page);
    }, {hasTouch: true});
  }

  for (const units of ['mg/dl', 'mmol']) {
    it('preserves glucose/forecast positions and hover data in ' + units, async function () {
      await withChart(async page => {
        const result = await page.evaluate(() => {
          const {client, mouse, tooltip} = window.chartFixture;
          client.entries = [{type: 'sgv', mills: client.now - 3600000, mgdl: 126, color: 'green'}];
          client.chart.getForecastData = () => [{type: 'forecast', forecastType: 'IOB', mills: client.now, mgdl: 144, color: 'blue'}];
          client.renderer.addFocusCircles();
          const dot = client.chart.focus.select('.entry-dot');
          const result = {cx: +dot.attr('cx'), cy: +dot.attr('cy'), expectedY: client.chart.yScale(client.settings.units === 'mmol' ? 7 : 126), hovers: []};
          [dot.node(), client.chart.focus.select('.forecast-dot').node()].forEach((node, index) => {
            mouse(node, 'mouseover', 100 + index * 750, 50 + index * 20);
            const over = tooltip();
            mouse(node, 'mouseout', 0, 0);
            result.hovers.push({over, out: tooltip().display});
          });
          client.entries = [];
          client.renderer.addFocusCircles();
          result.remaining = client.chart.focus.selectAll('.entry-dot').size();
          return result;
        });
        assert.equal(result.cx, 600);
        assert.equal(result.cy, result.expectedY);
        result.hovers.forEach(({over, out}, index) => {
          assert.equal(over.display, 'block');
          assert.equal(over.left, index ? '740px' : '100px');
          assert.equal(over.top, index ? '85px' : '65px');
          assert.ok(over.text.includes(index ? 'IOB' : String(units === 'mmol' ? 7 : 126)));
          assert.equal(out, 'none');
        });
        assert.equal(result.remaining, 0);
      }, units);
    });
  }

  async function touch(page, selector, type, x, y, space) {
    const coordinates = await page.evaluate(({x, y, space}) => {
      const point = new DOMPoint(x, y).matrixTransform(window.chartFixture.client.chart[space].node().getScreenCTM());
      return {clientX: point.x, clientY: point.y};
    }, {x, y, space});
    const contact = {identifier: 1, ...coordinates};
    // Playwright constructs the engine's native Touch/TouchList objects (WebKit
    // uses document.createTouch), preserving real DOM event handling.
    await page.locator(selector).first().dispatchEvent(type, {
      touches: type === 'touchend' ? [] : [contact],
      changedTouches: [contact], targetTouches: type === 'touchend' ? [] : [contact]
    });
  }

  async function brushGesture(page, input, x, endX = x) {
    if (input === 'mouse') {
      const points = await page.evaluate(({x, endX}) => {
        const overlay = window.chartFixture.client.chart.theBrush.select('.overlay').node();
        return [x, endX].map(value => {
          const point = new DOMPoint(value, 50).matrixTransform(overlay.getScreenCTM());
          return {x: point.x, y: point.y};
        });
      }, {x, endX});
      // Hit-test the actual overlay with browser mouse input, rather than
      // dispatching directly to a chosen DOM node.
      await page.mouse.move(points[0].x, points[0].y);
      await page.mouse.down();
      if (endX !== x) await page.mouse.move(points[1].x, points[1].y);
      await page.mouse.up();
    } else {
      const selector = '.chart-context .brush .overlay';
      await touch(page, selector, 'touchstart', x, 50, 'theBrush');
      if (endX !== x) await touch(page, selector, 'touchmove', endX, 50, 'theBrush');
      await touch(page, selector, 'touchend', endX, 50, 'theBrush');
    }
    return page.evaluate(() => {
      const {client, d3} = window.chartFixture;
      const range = client.chart.createBrushedRange();
      return {selection: d3.brushSelection(client.chart.theBrush.node()), range: range[1] - range[0], focus: client.focusRangeMS};
    });
  }

  for (const input of ['mouse', 'touch']) {
    it('centers, clamps and moves the context brush repeatedly using ' + input, async function () {
      await withChart(async page => {
        for (const x of [450, 10, 890]) {
          const result = await brushGesture(page, input, x);
          const left = Math.max(0, Math.min(675, x - 112.5));
          assert.deepEqual(result.selection, [left, left + 225]);
          assert.equal(result.range, result.focus);
        }
      });
    });
    it('drags the selected context window using ' + input, async function () {
      await withChart(async page => {
        const result = await brushGesture(page, input, 450, 550);
        assert.deepEqual(result.selection, [437.5, 662.5]);
      });
    });
    it('drags the context window back to now after the chart was drawn before layout, using ' + input, async function () {
      await withChart(async page => {
        await page.evaluate(() => {
          const {client} = window.chartFixture;
          document.querySelector('#chartContainer').style.width = '900px';
          client.chart.update(false);
        });
        await brushGesture(page, input, 450);
        const result = await brushGesture(page, input, 450, 1000);
        assert.deepEqual(result.selection, [675, 900]);
        assert.equal(await page.evaluate(() => window.chartFixture.client.chart.inRetroMode()), false);
      }, 'mg/dl', {width: 880});
    });
  }

  // wheel scrolling of the context window (#6676); the window starts at now: [675, 900]

  // real input through the browser
  async function realWheel(page, deltaX, deltaY, shift) {
    const box = await page.locator('#chartContainer .x.brush .overlay').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    // wait until the chart handled the event
    const handled = page.evaluate(() => new Promise(resolve => {
      window.addEventListener('wheel', event => resolve(event.defaultPrevented), {once: true});
    }));
    if (shift) await page.keyboard.down('Shift');
    await page.mouse.wheel(deltaX, deltaY);
    if (shift) await page.keyboard.up('Shift');
    const prevented = await handled;
    return page.evaluate(prevented => {
      const {client, d3} = window.chartFixture;
      return {prevented, selection: d3.brushSelection(client.chart.theBrush.node()), retro: client.chart.inRetroMode()};
    }, prevented);
  }

  // several events in one gesture; {wait: ms} pauses
  async function wheelEvents(page, ...steps) {
    return page.evaluate(async steps => {
      const {client, d3} = window.chartFixture;
      const overlay = client.chart.theBrush.select('.overlay').node();
      let event;
      for (const step of steps) {
        if (step.wait) {
          await new Promise(resolve => setTimeout(resolve, step.wait));
        } else {
          event = new WheelEvent('wheel', Object.assign({bubbles: true, cancelable: true, view: window}, step));
          overlay.dispatchEvent(event);
        }
      }
      return {prevented: event.defaultPrevented, selection: d3.brushSelection(client.chart.theBrush.node()), retro: client.chart.inRetroMode()};
    }, steps);
  }

  it('stops the context window at the start of the chart', async function () {
    await withChart(async page => {
      assert.deepEqual(await realWheel(page, -5000, 0), {prevented: true, selection: [0, 225], retro: true});
    });
  });

  it('goes back to live when the context window reaches now again', async function () {
    await withChart(async page => {
      await realWheel(page, -100, 0); // back in time first
      assert.deepEqual(await realWheel(page, 5000, 0), {prevented: true, selection: [675, 900], retro: false});
    });
  });

  // horizontal moves the window; vertical scrolls the page, or the window with Shift
  const pageScrolls = {prevented: false, selection: [675, 900], retro: false};
  for (const [gesture, deltaX, deltaY, shift, expected] of [
    ['mouse wheel', 0, 100, false, pageScrolls],
    ['mouse wheel + Shift', 0, -100, true, {prevented: true, selection: [575, 800], retro: true}],
    ['trackpad, mostly vertical', -2, 40, false, pageScrolls],
    ['trackpad + Shift, mostly vertical', 2, -40, true, {prevented: true, selection: [635, 860], retro: true}],
    ['trackpad, mostly horizontal', -100, 5, false, {prevented: true, selection: [575, 800], retro: true}],
    ['trackpad + Shift, mostly horizontal', -100, 5, true, {prevented: true, selection: [575, 800], retro: true}]
  ]) {
    it('handles a real wheel gesture: ' + gesture, async function () {
      await withChart(async page => {
        assert.deepEqual(await realWheel(page, deltaX, deltaY, shift), expected);
      });
    });
  }

  // finger wobble during a vertical scroll is ignored
  it('ignores finger wobble during a vertical scroll', async function () {
    await withChart(async page => {
      assert.deepEqual(await wheelEvents(page, {deltaY: 3}, {deltaX: 1}), {prevented: false, selection: [675, 900], retro: false});
    });
  });

  it('ignores finger wobble during a vertical scroll with Shift', async function () {
    await withChart(async page => {
      // follows the 3 px up, not the wobble
      assert.deepEqual(await wheelEvents(page, {deltaY: -3, shiftKey: true}, {deltaX: 1, shiftKey: true}), {prevented: false, selection: [672, 897], retro: true});
    });
  });

  it('scrolls horizontally again once the vertical gesture is over', async function () {
    await withChart(async page => {
      assert.deepEqual(await wheelEvents(page, {deltaY: 3}, {wait: 200}, {deltaX: -50}), {prevented: true, selection: [625, 850], retro: true});
    });
  });

  it('keeps treatments read-only when editing is disabled', async function () {
    await withChart(async page => {
      const result = await page.evaluate(() => {
        const {d3, treatment, mouse, tooltip} = window.chartFixture;
        const node = treatment(false);
        mouse(node, 'mouseover', 120, 80);
        return {editable: !!d3.select(node).on('mousedown.drag'), tooltip: tooltip()};
      });
      assert.equal(result.editable, false);
      assert.ok(result.tooltip.text.includes('Carbs: 20'));
      assert.equal(result.tooltip.top, '95px');
    });
  });

  it('moves a treatment by touch and restores the chart on cancel', async function () {
    await withChart(async page => {
      const dialogs = [];
      page.on('dialog', async dialog => {dialogs.push(dialog.type()); await dialog.dismiss();});
      await page.evaluate(() => window.chartFixture.treatment(true));
      await touch(page, '.draggable-treatment', 'touchstart', 600, 200, 'focus');
      await touch(page, '.draggable-treatment', 'touchmove', 400, 150, 'focus');
      const text = await page.evaluate(() => window.chartFixture.tooltip().text);
      await touch(page, '.draggable-treatment', 'touchend', 400, 150, 'focus');
      const result = await page.evaluate(() => {
        const {client, emitted} = window.chartFixture;
        return {emitted, basals: client.chart.basals.attr('display'), drag: client.chart.drag.selectAll('.drag-droparea,.arrow').size()};
      });
      assert.ok(text.includes('Move'));
      assert.deepEqual(dialogs, ['confirm']);
      assert.deepEqual(result.emitted, []);
      assert.equal(result.basals, '');
      assert.equal(result.drag, 0);
    });
  });

  // The treatment-drag handlers clamp the pointer to the focus chart
  // (renderer.js drag start/drag). The clamped x becomes the treatment's new
  // created_at, so a drag released past an edge must land on the axis bound,
  // read from the axis at release, never on a time off the chart.
  it('clamps a treatment dragged past the right edge to the time at the edge of the chart', async function () {
    await withChart(async page => {
      page.on('dialog', dialog => dialog.accept());
      const result = await page.evaluate(() => {
        const {client, treatment, mouse, tooltip, emitted} = window.chartFixture;
        const node = treatment(true), space = client.chart.focus.node();
        const width = +client.chart.charts.attr('width');
        mouse(node, 'mousedown', 600, 200, 1, space);
        mouse(window, 'mousemove', width + 300, 150, 1, space);
        const text = tooltip().text;
        const arrow = +client.chart.drag.select('.arrow').attr('x2');
        mouse(window, 'mouseup', width + 300, 150, 0, space);
        return {text, arrow, width, emitted,
          edge: client.chart.xScale.invert(width).toISOString(),
          unclamped: client.chart.xScale.invert(width + 300).toISOString()};
      });
      assert.ok(result.text.includes('Move'), result.text);
      assert.equal(result.arrow, result.width);
      assert.notEqual(result.edge, result.unclamped);
      assert.equal(result.emitted.length, 2);
      assert.equal(result.emitted[1][0], 'dbUpdate');
      assert.deepEqual(result.emitted[1][1].data, {created_at: result.edge});
    });
  });

  it('clamps a treatment dragged past the left and bottom edges into the drop areas there', async function () {
    await withChart(async page => {
      const dialogs = [];
      page.on('dialog', async dialog => {dialogs.push(dialog.message()); await dialog.dismiss();});
      for (const [x, y, operation] of [[-200, 150, 'Remove'], [400, 1000, 'Move insulin']]) {
        const result = await page.evaluate(({x, y}) => {
          const {client, treatment, mouse, tooltip} = window.chartFixture;
          client.chart.focus.selectAll('.draggable-treatment').remove();
          const node = treatment(true), space = client.chart.focus.node();
          mouse(node, 'mousedown', 600, 200, 1, space);
          mouse(window, 'mousemove', x, y, 1, space);
          const text = tooltip().text;
          const arrow = client.chart.drag.select('.arrow');
          const at = [+arrow.attr('x2'), +arrow.attr('y2')];
          mouse(window, 'mouseup', x, y, 0, space);
          return {text, at, focusHeight: client.chart.focusHeight};
        }, {x, y});
        assert.ok(result.text.includes('Operation: ' + operation + 'New time'), result.text);
        assert.deepEqual(result.at, [Math.max(0, x), Math.min(y, result.focusHeight)]);
      }
      // Both confirms were dismissed, so nothing was sent.
      assert.equal(dialogs.length, 2);
      assert.deepEqual(await page.evaluate(() => window.chartFixture.emitted), []);
    });
  });

  it('preserves duration treatment geometry and hover details', async function () {
    await withChart(async page => {
      const result = await page.evaluate(() => {
        const {client, mouse, tooltip} = window.chartFixture;
        client.ddata.treatments = [{eventType: 'Exercise', notes: 'Walk & rest', mills: client.now - 3600000, duration: 30}];
        client.ddata.tempTargetTreatments = [];
        client.renderer.addTreatmentCircles(new Date(client.now));
        const duration = client.chart.focus.select('.g-duration');
        mouse(duration.node(), 'mouseover', 110, 90);
        const over = tooltip();
        mouse(duration.node(), 'mouseout', 0, 0);
        return {width: +duration.select('rect').attr('width'), over, out: tooltip().display};
      });
      assert.equal(result.width, 150);
      assert.ok(result.over.text.includes('Walk & rest'));
      assert.equal(result.over.left, '110px');
      assert.equal(result.over.top, '105px');
      assert.equal(result.out, 'none');
    });
  });

  it('preserves profile switch hover details and literal text', async function () {
    await withChart(async page => {
      const result = await page.evaluate(() => {
        const {client, mouse, tooltip} = window.chartFixture;
        client.settings.extendedSettings = {basal: {render: 'default'}};
        client.profilefunctions = {listBasalProfiles: () => ['Default', 'Exercise'], activeProfileToTime: () => 'Default'};
        client.ddata.profileTreatments = [{eventType: 'Profile Switch', profile: 'Exercise & rest', mills: client.now - 3600000, notes: '<b>literal</b>'}];
        client.renderer.addTreatmentProfiles(client);
        const profile = client.chart.basals.select('.g-profile').node();
        mouse(profile, 'mouseover', 120, 80);
        const over = tooltip();
        mouse(profile, 'mouseout', 0, 0);
        return {over, out: tooltip().display};
      });
      assert.ok(result.over.text.includes('Exercise & rest'));
      assert.ok(result.over.text.includes('<b>literal</b>'));
      assert.equal(result.over.left, '120px');
      assert.equal(result.over.top, '95px');
      assert.equal(result.out, 'none');
    });
  });

  for (const [operation, x, y, eventName] of [
    ['Move', 400, 150, 'dbUpdate'], ['Remove', 20, 150, 'dbRemove'],
    ['Remove carbs', 20, 20, 'dbUpdateUnset'], ['Remove insulin', 20, 380, 'dbUpdateUnset'],
    ['Move carbs', 400, 20, 'dbUpdateUnset'], ['Move insulin', 400, 380, 'dbUpdateUnset']
  ]) {
    for (const confirmed of [true, false]) {
      it(operation + ' emits the correct treatment operation only when confirmed=' + confirmed, async function () {
        await withChart(async page => {
          const dialogs = [];
          page.on('dialog', async dialog => {dialogs.push(dialog.type()); await (confirmed ? dialog.accept() : dialog.dismiss());});
          for (let cycle = 0; cycle < 2; cycle++) {
            const result = await page.evaluate(({x, y}) => {
              const {client, treatment, mouse, tooltip} = window.chartFixture;
              client.chart.focus.selectAll('.draggable-treatment').remove();
              const node = treatment(true), space = client.chart.focus.node();
              mouse(node, 'mousedown', 600, 200, 1, space);
              const hidden = client.chart.basals.attr('display');
              mouse(window, 'mousemove', x, y, 1, space);
              const text = tooltip().text;
              mouse(window, 'mouseup', x, y, 0, space);
              return {hidden, text, drag: client.chart.drag.selectAll('.drag-droparea,.arrow').size(), basals: client.chart.basals.attr('display')};
            }, {x, y});
            assert.equal(result.hidden, 'none');
            assert.ok(result.text.includes(operation));
            // The arrow goes once the server has answered.
            await page.waitForFunction(() => window.chartFixture.pending === 0);
            assert.equal(await page.evaluate(() => window.chartFixture.client.chart.drag.selectAll('.drag-droparea,.arrow').size()), 0);
            assert.equal(result.basals, '');
          }
          assert.deepEqual(dialogs, ['confirm', 'confirm']);
          await page.waitForFunction(() => window.chartFixture.pending === 0);
          const {emitted, movedAt} = await page.evaluate(x => ({emitted: window.chartFixture.emitted, movedAt: window.chartFixture.client.chart.xScale.invert(x).toISOString()}), x);
          if (!confirmed) return assert.deepEqual(emitted, []);
          const split = operation === 'Move carbs' || operation === 'Move insulin';
          const move = operation === 'Move';
          // A time change also clears the fields the page derived at the old
          // time (BF-103), so Move sends an unset before its update.
          const stale = {mills: 1, endmills: 1, mgdl: 1, scaled: 1};
          assert.equal(emitted.length, split || move ? 4 : 2);
          for (let index = 0; index < emitted.length; index += split || move ? 2 : 1) {
            if (split) {
              // The new record is stored first; the original loses the moved
              // amount only once the server has stored it.
              assert.equal(emitted[index][0], 'dbAdd');
              const data = emitted[index][1].data;
              assert.equal(data.created_at, movedAt);
              assert.equal(data._id, undefined);
              assert.equal(data.NSCLIENT_ID, undefined);
              assert.equal(data.carbs, operation === 'Move carbs' ? 20 : undefined);
              assert.equal(data.insulin, operation === 'Move insulin' ? 2 : undefined);
              // nothing the page derived at the old time is written to the new record
              for (const field of ['mills', 'date', 'mgdl', 'scaled', 'endmills']) assert.equal(data[field], undefined, field);
            }
            const [name, payload] = emitted[split ? index + 1 : index];
            assert.equal(name, move ? 'dbUpdateUnset' : eventName);
            assert.equal(payload._id, 'treatment-1');
            assert.equal(payload.collection, 'treatments');
            if (move) {
              assert.deepEqual(payload.data, stale);
              assert.equal(emitted[index + 1][0], eventName);
              assert.equal(emitted[index + 1][1]._id, 'treatment-1');
              assert.deepEqual(emitted[index + 1][1].data, {created_at: movedAt});
            }
            if (operation === 'Remove carbs') assert.deepEqual(payload.data, {carbs: 1});
            if (operation === 'Remove insulin') assert.deepEqual(payload.data, {insulin: 1});
            if (operation === 'Move carbs') assert.deepEqual(payload.data, {carbs: 1, ...stale});
            if (operation === 'Move insulin') assert.deepEqual(payload.data, {insulin: 1, ...stale});
          }
        });
      });
    }
  }

  // Drag the treatment to Move insulin and accept every dialog; returns the
  // dialogs' text and what the page sent once every reply has arrived.
  // `until` is how many writes and dialogs to wait for (retries are spaced
  // out, so no reply pending is not yet the end); it gives up after 10 s and
  // returns what it has.
  async function moveInsulin(page, stored, until = {}) {
    const {emits = 1, dialogs: shown = 1} = until;
    const dialogs = [];
    page.on('dialog', async dialog => {dialogs.push(dialog.type() + ': ' + dialog.message()); await dialog.accept();});
    await page.evaluate(stored => {
      const {client, treatment, mouse} = window.chartFixture;
      const node = treatment(true, stored), space = client.chart.focus.node();
      mouse(node, 'mousedown', 600, 200, 1, space);
      mouse(window, 'mousemove', 400, 380, 1, space);
      mouse(window, 'mouseup', 400, 380, 0, space);
    }, stored);
    for (let waited = 0; waited < 10000; waited += 50) {
      const {pending, sent} = await page.evaluate(() => ({pending: window.chartFixture.pending, sent: window.chartFixture.emitted.length}));
      if (pending === 0 && sent >= emits && dialogs.length >= shown) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    // Anything sent late (an extra retry or write) is caught here.
    await new Promise(resolve => setTimeout(resolve, 300));
    return {dialogs, emitted: await page.evaluate(() => window.chartFixture.emitted)};
  }

  it('Move insulin on a record an older version stored with number text stores the new record, then takes the insulin off the original', async function () {
    await withChart(async page => {
      const {dialogs, emitted} = await moveInsulin(page, {protein: '.5', fat: '7', enteredinsulin: '1e1'});
      assert.deepEqual(emitted.map(([name]) => name), ['dbAdd', 'dbUpdateUnset']);
      const data = emitted[0][1].data;
      assert.deepEqual([data.insulin, data.protein, data.fat, data.enteredinsulin, data.carbs], [2, 0.5, 7, 10, undefined]);
      assert.deepEqual(clinicalFields.normalize(JSON.parse(JSON.stringify(data)), 'treatments'), []);
      assert.equal(emitted[1][1]._id, 'treatment-1');
      assert.deepEqual(emitted[1][1].data, {insulin: 1, mills: 1, endmills: 1, mgdl: 1, scaled: 1});
      assert.equal(dialogs.length, 1);
      assert.ok(dialogs[0].startsWith('confirm: '));
    });
  });

  for (const [label, reply, reason] of [
    ['refused by the server', null, 'record: dateString must be an ISO 8601 date string with an explicit UTC offset'],
    ['not permitted', {result: 'Not permitted'}, 'Not permitted'],
    ['answered with nothing stored', [], 'no record stored'],
    ['matched to the original record', [{_id: 'treatment-1', eventType: 'Meal Bolus'}], 'matched the original record']
  ]) {
    it('Move insulin leaves the original unchanged and tells the user when the new record is ' + label, async function () {
      await withChart(async page => {
        if (reply) await page.evaluate(reply => {window.chartFixture.reply = () => reply;}, reply);
        // Refused through the real rule: a stored time without a UTC offset,
        // which the page does not rewrite.
        const {dialogs, emitted} = await moveInsulin(page, reply ? {} : {dateString: '2026-01-02T10:00:00'});
        assert.deepEqual(emitted.map(([name]) => name), ['dbAdd']);
        assert.equal(dialogs.length, 2);
        assert.equal(dialogs[1], 'alert: Saving record failed: ' + reason);
      });
    });
  }
  // The second write (taking the amount off the original) after the new
  // record is stored. Each reply list is used in turn; the last one repeats.
  function replies(page, lists) {
    return page.evaluate(lists => {
      const fixture = window.chartFixture, base = fixture.reply;
      fixture.reply = (name, payload) => {
        const list = lists[name];
        return list ? (list.length > 1 ? list.shift() : list[0]) : base(name, payload);
      };
    }, lists);
  }
  const TWICE = 'insulin may now be on two treatments';

  for (const [label, first] of [['fails', {result: 'Unable to process update'}], ['gets no reply', 'no reply'],
    ['is refused', {result: 'Not permitted'}]]) {
    it('Move insulin tries again when taking the insulin off the original ' + label + ', and stops once it is done', async function () {
      await withChart(async page => {
        await replies(page, {dbUpdateUnset: [first, {result: 'success'}]});
        const {dialogs, emitted} = await moveInsulin(page, {}, {emits: 3});
        assert.deepEqual(emitted.map(([name]) => name), ['dbAdd', 'dbUpdateUnset', 'dbUpdateUnset']);
        assert.deepEqual(emitted[2][1], emitted[1][1]);
        assert.equal(emitted[2][1]._id, 'treatment-1');
        assert.deepEqual(dialogs.map(text => text.split(':')[0]), ['confirm']);
      });
    });
  }

  it('Move insulin removes the new record and tells the user when the original keeps refusing the change', async function () {
    await withChart(async page => {
      await replies(page, {dbUpdateUnset: [{result: 'Not permitted'}]});
      const {dialogs, emitted} = await moveInsulin(page, {}, {emits: 5, dialogs: 2});
      assert.deepEqual(emitted.map(([name]) => name), ['dbAdd', 'dbUpdateUnset', 'dbUpdateUnset', 'dbUpdateUnset', 'dbRemove']);
      assert.match(emitted[4][1]._id, /^added-/);
      assert.equal(emitted[4][1].collection, 'treatments');
      assert.deepEqual(dialogs.slice(1), ['alert: Saving record failed: Not permitted']);
    });
  });

  it('Move insulin tells the user which two treatments to check when the new record cannot be removed either', async function () {
    await withChart(async page => {
      await replies(page, {dbUpdateUnset: [{result: 'Not permitted'}], dbRemove: [{result: 'Not permitted'}]});
      const {dialogs, emitted} = await moveInsulin(page, {}, {emits: 7, dialogs: 2});
      assert.deepEqual(emitted.map(([name]) => name), ['dbAdd', 'dbUpdateUnset', 'dbUpdateUnset', 'dbUpdateUnset', 'dbRemove', 'dbRemove', 'dbRemove']);
      assert.equal(dialogs.length, 2);
      assert.ok(dialogs[1].startsWith('alert: Saving record failed: Not permitted. ' + TWICE + ', at '), dialogs[1]);
      // The original's time and the new one, as the page shows times.
      const times = await page.evaluate(([from, to]) => [new Date(from).toLocaleTimeString(), new Date(to).toLocaleTimeString()],
        [await page.evaluate(() => window.chartFixture.client.now - 3600000), emitted[0][1].data.created_at]);
      assert.ok(dialogs[1].endsWith(', at ' + times[0] + ' and ' + times[1] + ': remove it from one'), dialogs[1]);
    });
  });

  it('Move insulin keeps the new record and tells the user when the server cannot say whether the original changed', async function () {
    await withChart(async page => {
      // The change may have been written; removing the new record could
      // then lose the insulin.
      await replies(page, {dbUpdateUnset: [{result: 'Unable to process update'}]});
      const {dialogs, emitted} = await moveInsulin(page, {}, {emits: 4, dialogs: 2});
      assert.deepEqual(emitted.map(([name]) => name), ['dbAdd', 'dbUpdateUnset', 'dbUpdateUnset', 'dbUpdateUnset']);
      assert.equal(dialogs.length, 2);
      assert.ok(dialogs[1].startsWith('alert: Saving record failed: Unable to process update. ' + TWICE + ', at '), dialogs[1]);
    });
  });

  it('Move insulin warns about two treatments when the new record gets no reply', async function () {
    await withChart(async page => {
      await replies(page, {dbAdd: ['no reply']});
      const {dialogs, emitted} = await moveInsulin(page, {}, {emits: 1, dialogs: 2});
      assert.deepEqual(emitted.map(([name]) => name), ['dbAdd']);
      assert.ok(dialogs[1].startsWith('alert: Saving record failed: no reply. ' + TWICE + ', at '), dialogs[1]);
    });
  });

  it('Move insulin on a record whose insulin holds no number writes nothing and tells the user', async function () {
    await withChart(async page => {
      const {dialogs, emitted} = await moveInsulin(page, {insulin: 'abc'}, {emits: 0, dialogs: 2});
      assert.deepEqual(emitted, []);
      assert.deepEqual(dialogs.slice(1), ['alert: Saving record failed: insulin holds no number']);
    });
  });
});
