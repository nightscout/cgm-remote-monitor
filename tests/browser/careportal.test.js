'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {once} = require('node:events');
const express = require('express');
const ejs = require('ejs');
const {withPage} = require('./fixture');

const profileData = {
  defaultProfile: 'Default', units: 'mg/dl', store: {Default: {
    dia: 3, units: 'mg/dl', basal: [{time: '00:00', timeAsSeconds: 0, value: 1}],
    carbratio: [{time: '00:00', timeAsSeconds: 0, value: 10}],
    sens: [{time: '00:00', timeAsSeconds: 0, value: 50}],
    target_low: [{time: '00:00', timeAsSeconds: 0, value: 100}],
    target_high: [{time: '00:00', timeAsSeconds: 0, value: 120}]
  }}
};

const emptyFailureMessage = 'Nightscout returned an error without details. Check Loop before submitting again, and ask the Nightscout administrator to check the server logs.';
const connectionFailureMessage = 'Could not confirm whether Loop received this command. Check your connection and Loop before submitting it again.';
const authorizationFailureMessage = 'Authorization failed. Reauthorize Nightscout access or ask the administrator to check your Loop command permissions.';

describe('careportal in a real browser', function () {
  let server, origin, requests, loopResponse, markup, siteUnits = 'mg/dl';
  before(async function () {
    const root = path.resolve(__dirname, '../..');
    const file = path.join(root, 'views/index.html');
    const settings = structuredClone(require('../fixtures/default-server-settings'));
    markup = ejs.render(fs.readFileSync(file, 'utf8'), {type: 'index', title: '', bundle: '/bundle', settings: settings.settings}, {filename: file});
    const html = '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/css/main.css"><link rel="stylesheet" href="/css/ui-darkness/jquery-ui.min.css"></head><body></body></html>';
    const css = fs.readFileSync(path.join(root, 'static/css/main.css'), 'utf8')
      .replace("@import url('https://fonts.googleapis.com/css?family=Ubuntu:400,700');", '');
    settings.settings.showPlugins = 'iob careportal boluscalc';
    // openaps supplies the Temporary Target event type.
    settings.settings.enable += ' boluscalc food openaps';
    const app = express();
    app.use(express.urlencoded({extended: true}));
    app.use((request, response, next) => {
      if (request.path.startsWith('/api/') || request.path.startsWith('/translations/')) {
        requests.push({method: request.method, path: request.path, query: request.query, data: request.body});
      }
      next();
    });
    app.get('/', (request, response) => response.type('html').send(html));
    app.get('/api/v1/status.json', (request, response) => response.json({...settings, settings: {...settings.settings, units: siteUnits}}));
    app.get('/api/v1/verifyauth', (request, response) => response.json({message: 'OK'}));
    app.get('/api/v1/adminnotifies', (request, response) => response.json({message: {notifies: [], notifyCount: 0}}));
    app.get('/translations/{*path}', (request, response) => response.json({}));
    app.post('/api/v1/treatments/', (request, response) => response.json({message: 'OK'}));
    app.post('/api/v2/notifications/loop', (request, response) => {
      const {status, body, delay} = loopResponse;
      const send = () => response.status(status).type('text').send(body);
      if (delay) {
        const timer = setTimeout(send, delay);
        response.once('close', () => clearTimeout(timer));
      } else send();
    });
    app.get('/css/main.css', (request, response) => response.type('css').send(css));
    app.use('/bundle', express.static(path.join(root, 'node_modules/.cache/_ns_cache/public')));
    app.use(express.static(path.join(root, 'static')));
    server = http.createServer(app);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = 'http://127.0.0.1:' + server.address().port;
  });
  after(async function () {
    if (server) await new Promise(resolve => server.close(resolve));
  });

  async function withApp(run, {timezoneId = 'UTC', now = '2024-10-26T04:00:00Z', profile = false, units = 'mg/dl'} = {}) {
    requests = [];
    siteUnits = units;
    loopResponse = {status: 200, body: 'OK'};
    await withPage(origin, async ({page}) => {
      const dialogs = [];
      page.on('dialog', async dialog => {
        dialogs.push({type: dialog.type(), message: dialog.message()});
        await dialog.accept();
      });
      await page.clock.setFixedTime(new Date(now));
      await page.goto(origin);
      await page.evaluate(markup => {
        // Parse the trusted production template inertly, then move its body
        // nodes into the fixture. Boot manually after installing finite socket
        // responses; service workers and audio are outside this form suite.
        const parsed = new DOMParser().parseFromString(markup, 'text/html');
        parsed.querySelectorAll('script').forEach(script => script.remove());
        parsed.querySelectorAll('audio').forEach(audio => {audio.preload = 'none';});
        document.body.replaceChildren(...parsed.body.childNodes);
      }, markup);
      await page.addScriptTag({url: origin + '/bundle/js/bundle.app.js'});
      await page.evaluate(() => {
        const state = window.careportalFixture = {sockets: [], emitted: [], posts: [], closed: [], failures: []};
        window.io = {connect() {
          const socket = {
            on(event, callback) {if (event === 'connect') queueMicrotask(callback); return socket;},
            emit(event, data, callback) {
              state.emitted.push({event, data});
              if (callback) callback({read: true});
              return socket;
            }
          };
          state.sockets.push(socket);
          return socket;
        }};
        window.$.ajaxPrefilter((options, original, jqXHR) => {
          if (options.url === '/api/v2/notifications/loop') {
            jqXHR.fail((xhr, textStatus) => state.failures.push({status: xhr.status, textStatus}));
          }
          if (options.url === '/api/v1/treatments/') {
            const data = original.data;
            state.posts.push({eventType: data.eventType, created_at: data.created_at,
              eventTimeType: Object.prototype.toString.call(data.eventTime), eventTime: data.eventTime?.toISOString(),
              boluscalc: data.boluscalc ? JSON.parse(JSON.stringify(data.boluscalc)) : undefined});
          }
        });
        return new Promise(resolve => window.Nightscout.client.init(resolve));
      });
      await page.waitForFunction(() => window.$.active === 0 && window.Nightscout.client.hashauth.isAuthenticated());
      await page.evaluate(({profile, record}) => {
        const client = window.Nightscout.client;
        const data = {sgvs: [{mgdl: 100, mills: Date.now(), direction: 'Flat', type: 'sgv'}], treatments: []};
        if (profile) Object.assign(data, {devicestatus: [], profiles: [record]});
        client.dataUpdate(data);
        const close = client.browserUtils.closeDrawer;
        client.browserUtils.closeDrawer = function (selector) {
          window.careportalFixture.closed.push(selector);
          return close.apply(this, arguments);
        };
      }, {profile, record: profileData});
      assert.equal(requests.filter(r => r.path === '/api/v1/status.json').length, 1);
      assert.equal(requests.filter(r => r.path.startsWith('/translations/')).length, 1);
      assert.equal(requests.filter(r => r.path === '/api/v1/verifyauth').length, 1);
      assert.deepEqual(await page.evaluate(() => ({sockets: window.careportalFixture.sockets.length,
        auth: window.careportalFixture.emitted.filter(e => e.event === 'authorize').length,
        chart: !!window.Nightscout.client.chart, units: window.Nightscout.client.settings.units})),
      {sockets: 2, auth: 1, chart: true, units});
      await run({page, dialogs});
    }, {timezoneId});
  }

  async function openCareportal(page) {
    await page.locator('#treatmentDrawerToggle').click();
    await page.locator('#eventType').waitFor({state: 'visible'});
  }

  async function submit(page, selector = '#treatmentDrawer button') {
    await page.locator(selector).click();
    await page.waitForFunction(() => window.$.active === 0);
  }

  it('open careportal, and enter a treatment', async function () {
    await withApp(async ({page, dialogs}) => {
      await openCareportal(page);
      await page.locator('#eventType').selectOption('Snack Bolus');
      await page.locator('#glucoseValue').fill('100');
      await page.locator('#carbsGiven').fill('10');
      await page.locator('#insulinGiven').fill('0.60');
      await page.locator('#preBolus').selectOption('15');
      await page.locator('#notes').fill('Testing');
      await page.locator('#enteredBy').fill('Dad');
      await page.evaluate(() => {
        const portal = window.Nightscout.client.careportal;
        portal.eventTimeTypeChange(); portal.dateTimeFocus(); portal.dateTimeChange();
      });
      await submit(page);
      assert.deepEqual(dialogs.map(d => d.type), ['confirm']);
      for (const line of ['Event Type: Snack Bolus', 'Blood Glucose: 100', 'Carbs Given: 10', 'Insulin Given: 0.6', 'Carb Time: 15 mins', 'Notes: Testing', 'Entered By: Dad']) {
        assert.ok(dialogs[0].message.indexOf(line + '\n') > 0, line);
      }
      const posts = requests.filter(r => r.path === '/api/v1/treatments/');
      assert.equal(posts.length, 1);
      assert.equal(posts[0].method, 'POST');
      assert.equal(posts[0].data.eventType, 'Snack Bolus');
    });
  });

  // careportal temp-target double conversion: on an mmol site the form
  // converts the targets to mg/dL. The record must not still say mmol, and a
  // glucose value typed under another event type must not ride along hidden
  // (with one, the server keeps the label and the chart converts again).
  it('saves a Temporary Target on an mmol site once converted, without a hidden glucose value', async function () {
    await withApp(async ({page, dialogs}) => {
      await openCareportal(page);
      await page.locator('#eventType').selectOption('BG Check');
      await page.locator('#glucoseValue').fill('6.1');
      await page.locator('#eventType').selectOption('Temporary Target');
      assert.equal(await page.locator('#bg').isVisible(), false);
      await page.locator('#reason').selectOption('Manual');
      await page.locator('#targetBottom').fill('5.5');
      await page.locator('#targetTop').fill('5.5');
      await page.locator('#duration').fill('60');
      await submit(page);
      assert.deepEqual(dialogs.map(d => d.type), ['confirm'], JSON.stringify(dialogs));
      const posts = requests.filter(r => r.path === '/api/v1/treatments/');
      assert.equal(posts.length, 1);
      const posted = posts[0].data;
      assert.equal(posted.eventType, 'Temporary Target');
      // The chart reads the record as posted (the v1 API keeps the units label
      // when a glucose value is present): 99.09 mg/dL, not 1785.09.
      const ddata = require('../../lib/data/ddata')();
      ddata.treatments = [{...posted, _id: 'tt', mills: Date.now(), targetTop: Number(posted.targetTop),
        targetBottom: Number(posted.targetBottom), ...(posted.glucose ? {glucose: Number(posted.glucose)} : {})}];
      ddata.processTreatments(false);
      assert.deepEqual([ddata.tempTargetTreatments[0].targetBottom, ddata.tempTargetTreatments[0].targetTop].map(v => +v.toFixed(2)), [99.09, 99.09]);
      assert.equal(posted.glucose, undefined);
      assert.equal(posted.units, 'mg/dl');
      assert.equal(dialogs[0].message.indexOf('Blood Glucose'), -1, dialogs[0].message);
      assert.equal(await page.locator('#glucoseValue').inputValue(), '');
    }, {units: 'mmol'});
  });

  for (const testCase of [
    {time: '2024-10-25T23:00:00-05:00', timezoneId: 'America/Chicago', date: '2024-10-25', timeInput: '23:00', expected: '2024-10-26T04:00:00.000Z', wrong: '2024-10-27T04:00:00.000Z'},
    {time: '2024-10-26T01:00:00+03:00', timezoneId: 'Europe/Moscow', date: '2024-10-26', timeInput: '01:00', expected: '2024-10-25T22:00:00.000Z', wrong: '2024-10-24T22:00:00.000Z'}
  ]) {
    it('uses local timezone date, not UTC, when saving an other-time treatment (8304) ' + testCase.time, async function () {
      await withApp(async ({page, dialogs}) => {
        await openCareportal(page);
        assert.equal(await page.locator('#eventDateValue').inputValue(), testCase.date);
        assert.equal(await page.locator('#eventTimeValue').inputValue(), testCase.timeInput);
        await page.locator('#eventType').selectOption('BG Check');
        await page.locator('#glucoseValue').fill('100');
        await page.locator('#othertime').check();
        await submit(page);
        assert.deepEqual(dialogs.map(d => d.type), ['confirm']);
        const posts = requests.filter(r => r.path === '/api/v1/treatments/');
        assert.equal(posts.length, 1);
        assert.equal(posts[0].data.eventType, 'BG Check');
        assert.equal(posts[0].data.created_at, testCase.expected);
        assert.notEqual(posts[0].data.created_at, testCase.wrong);
      }, {timezoneId: testCase.timezoneId, now: testCase.time});
    });
  }

  // The server stores declared number fields only as plain decimal text
  // (lib/server/clinical-fields.js); the forms must not send anything else.
  const clinicalFields = require('../../lib/server/clinical-fields');
  function refusals(data) {
    return clinicalFields.normalize(structuredClone(data), 'treatments', {api1: true}).map(p => p.message);
  }
  for (const testCase of [
    {name: 'a Combo Bolus with a blank duration', eventType: 'Combo Bolus',
      typed: {'#insulinGiven': '4', '#insulinSplitNow': '50', '#carbsGiven': '40'},
      expected: {insulin: '2', enteredinsulin: '4', splitNow: '50', splitExt: '50'}, absent: ['relative', 'duration']},
    {name: 'a Combo Bolus with a 0 duration', eventType: 'Combo Bolus',
      typed: {'#insulinGiven': '4', '#insulinSplitNow': '50', '#duration': '0'},
      expected: {insulin: '2', enteredinsulin: '4', duration: '0'}, absent: ['relative']},
    {name: 'numbers typed as .5 and 10,0', eventType: 'Meal Bolus',
      typed: {'#insulinGiven': '.5', '#carbsGiven': '10,0'}, expected: {insulin: '0.5', carbs: '10'}},
    {name: 'a Combo Bolus with a duration of 0 min', eventType: 'Combo Bolus',
      typed: {'#insulinGiven': '4', '#insulinSplitNow': '50', '#duration': '0 min'}, expected: {insulin: '2', duration: '0'}},
    {name: 'a Temp Basal percent typed as 20%', eventType: 'Temp Basal Start',
      typed: {'#percent': '20%', '#duration': '30'}, expected: {percent: '20', duration: '30'}},
    {name: 'a Temp Basal percent typed as +20', eventType: 'Temp Basal Start',
      typed: {'#percent': '+20', '#duration': '30'}, expected: {percent: '20'}},
    {name: 'a Temp Basal percent with a decimal comma', eventType: 'Temp Basal Start',
      typed: {'#percent': '20,5', '#duration': '30'}, expected: {percent: '20.5'}},
    {name: 'a tiny absolute Temp Basal', eventType: 'Temp Basal Start',
      typed: {'#absolute': '0.0000001', '#duration': '30'}, expected: {absolute: '0.0000001'}}
  ]) {
    it('sends ' + testCase.name + ' in a form the server stores', async function () {
      await withApp(async ({page, dialogs}) => {
        await openCareportal(page);
        await page.locator('#eventType').selectOption(testCase.eventType);
        for (const [selector, text] of Object.entries(testCase.typed)) {
          await page.locator(selector).fill('');
          await page.locator(selector).pressSequentially(text);
          await page.locator(selector).dispatchEvent('change');
        }
        await submit(page);
        assert.deepEqual(dialogs.map(d => d.type), ['confirm'], JSON.stringify(dialogs));
        const posts = requests.filter(r => r.path === '/api/v1/treatments/');
        assert.equal(posts.length, 1);
        const posted = posts[0].data;
        assert.deepEqual(refusals(posted), [], JSON.stringify(posted));
        for (const [field, value] of Object.entries(testCase.expected)) assert.equal(posted[field], value, field + ' in ' + JSON.stringify(posted));
        for (const field of testCase.absent || []) assert.equal(posted[field], undefined, field + ' in ' + JSON.stringify(posted));
      });
    });
  }

  it('sends Bolus Wizard carbs typed as .5 in a form the server stores', async function () {
    await withApp(async ({page, dialogs}) => {
      await page.locator('#boluscalcDrawerToggle').click();
      await page.locator('#bc_bg').fill('100');
      await page.locator('#bc_carbs').fill('');
      await page.locator('#bc_carbs').pressSequentially('.5');
      await submit(page, '#boluscalcDrawer button');
      assert.deepEqual(dialogs.map(d => d.type), ['confirm']);
      const posts = requests.filter(r => r.path === '/api/v1/treatments/');
      assert.equal(posts.length, 1);
      assert.deepEqual(refusals(posts[0].data), [], JSON.stringify(posts[0].data));
      assert.equal(posts[0].data.carbs, '0.5');
    }, {profile: true});
  });

  // Chrome and Edge drop a comma typed into a number input when their UI
  // language uses a decimal point, so 7,5 units became 75. Type key by key:
  // fill() sets the value without the browser's own filtering.
  async function type(page, selector, text) {
    await page.locator(selector).fill('');
    await page.locator(selector).pressSequentially(text);
  }
  for (const testCase of [
    {eventType: 'Meal Bolus', typed: {'#insulinGiven': '7,5', '#carbsGiven': '12,5', '#proteinGiven': '3,5', '#fatGiven': '1,5'},
      expected: {insulin: '7.5', carbs: '12.5', protein: '4', fat: '2'},
      confirm: ['Insulin Given: 7.5', 'Carbs Given: 12.5', 'Protein Given: 4', 'Fat Given: 2']},
    {eventType: 'Correction Bolus', typed: {'#insulinGiven': ',5'}, expected: {insulin: '0.5'}, confirm: ['Insulin Given: 0.5']},
    {eventType: 'Correction Bolus', typed: {'#insulinGiven': '\u09ed,\u09eb'}, expected: {insulin: '7.5'}, confirm: ['Insulin Given: 7.5']},
    {eventType: 'BG Check', units: 'mmol', typed: {'#glucoseValue': '7,5'}, expected: {glucose: '7.5'}, confirm: ['Blood Glucose: 7.5']},
    {eventType: 'Temp Basal Start', typed: {'#absolute': '0,85', '#duration': '30'}, expected: {absolute: '0.85'}, confirm: ['Basal value: 0.85']},
    {eventType: 'Temporary Target', units: 'mmol', typed: {'#targetTop': '7,5', '#targetBottom': '5,5', '#duration': '60'},
      expected: {}, confirm: ['Target Top: 7.5', 'Target Bottom: 5.5']}
  ]) {
    it('keeps a decimal comma typed in ' + testCase.eventType + ' ' + JSON.stringify(testCase.typed), async function () {
      await withApp(async ({page, dialogs}) => {
        await openCareportal(page);
        await page.locator('#eventType').selectOption(testCase.eventType);
        for (const [selector, text] of Object.entries(testCase.typed)) await type(page, selector, text);
        await submit(page);
        assert.deepEqual(dialogs.map(d => d.type), ['confirm'], JSON.stringify(dialogs));
        for (const line of testCase.confirm) assert.ok(dialogs[0].message.includes(line + '\n'), dialogs[0].message);
        const posts = requests.filter(r => r.path === '/api/v1/treatments/');
        assert.equal(posts.length, 1);
        assert.deepEqual(refusals(posts[0].data), [], JSON.stringify(posts[0].data));
        for (const [field, value] of Object.entries(testCase.expected)) assert.equal(posts[0].data[field], value, field);
      }, {units: testCase.units});
    });
  }

  for (const [selector, label, typed, field, value, unclear] of [
    ['#duration', 'Duration', '1,5 hours', 'duration', '90', ['1,440', '1,440 min', '1,000 min', '1h 30', '30s', 'abc']],
    ['#percent', 'Percent', '-20,5 %', 'percent', '-20.5', ['1,000', '20 x']]
  ]) {
    it('reads ' + typed + ' in ' + label + ' and names unclear text', async function () {
      await withApp(async ({page, dialogs}) => {
        await openCareportal(page);
        await page.locator('#eventType').selectOption('Temp Basal Start');
        for (const text of unclear) {
          await type(page, selector, text);
          await submit(page);
          assert.deepEqual(dialogs.splice(0), [{type: 'alert', message: label + ': ' + text + ' is not a valid number'}]);
        }
        await type(page, selector, typed);
        await submit(page);
        assert.ok(dialogs[0].message.includes(label + ': ' + value), dialogs[0].message);
        const posts = requests.filter(r => r.path === '/api/v1/treatments/');
        assert.deepEqual(posts.map(r => r.data[field]), [value]);
      });
    });
  }

  it('refuses text that is not clearly one number and keeps the form', async function () {
    await withApp(async ({page, dialogs}) => {
      await openCareportal(page);
      await page.locator('#eventType').selectOption('Meal Bolus');
      for (const text of ['1,000', '1.000', '1e3', '7,5,']) {
        await type(page, '#insulinGiven', text);
        dialogs.length = 0;
        await submit(page);
        assert.deepEqual(dialogs, [{type: 'alert', message: 'Insulin Given: ' + text + ' is not a valid number'}]);
        assert.equal(await page.locator('#insulinGiven').inputValue(), text);
      }
      assert.equal(requests.filter(r => r.path === '/api/v1/treatments/').length, 0);
      // A refused value does not follow the user to a form that hides it.
      await page.locator('#eventType').selectOption('BG Check');
      await type(page, '#glucoseValue', '100');
      dialogs.length = 0;
      await submit(page);
      assert.deepEqual(dialogs.map(d => d.type), ['confirm']);
    });
  });

  for (const [eventType, selector, text, field, value] of [
    ['Remote Bolus Entry', '#remoteBolus', '1,5', 'remoteBolus', '1.5'],
    ['Remote Carbs Entry', '#remoteCarbs', '7,5', 'remoteCarbs', '7.5'],
    ['Remote Carbs Entry', '#remoteAbsorption', '2,5', 'remoteAbsorption', '2.5'],
    ['Remote Bolus Entry', '#remoteBolus', '1,000']
  ]) {
    it((field ? 'sends' : 'refuses') + ' a Loop ' + eventType + ' typed as ' + text + ' in ' + selector, async function () {
      await withApp(async ({page, dialogs}) => {
        await page.evaluate(() => {
          const client = window.Nightscout.client, original = client.plugins.getAllEventTypes;
          const loopEvents = client.plugins('loop').getEventTypes({settings: client.settings, data: {profile: {data: [{loopSettings: {overridePresets: []}}]}}});
          client.plugins.getAllEventTypes = sbx => original.call(client.plugins, sbx).concat(loopEvents);
        });
        await openCareportal(page);
        await page.locator('#eventType').selectOption(eventType);
        await type(page, selector, text);
        await submit(page);
        const sent = requests.filter(r => r.path === '/api/v2/notifications/loop');
        assert.deepEqual(dialogs.map(d => d.type), [field ? 'confirm' : 'alert'], JSON.stringify(dialogs));
        assert.equal(sent.length, field ? 1 : 0);
        if (field) assert.equal(sent[0].data[field], value);
      });
    });
  }

  for (const [selector, unused, typed, insulin, posted] of [
    ['#bc_bg', '#bc_carbs', '10,5', '1.15', {glucose: '10.5'}],
    ['#bc_carbs', '#bc_bg', '20,5', '2.00', {carbs: '20.5'}] // the dose uses whole grams
  ]) {
    it('calculates a Bolus Wizard dose from ' + typed + ' typed in ' + selector, async function () {
      await withApp(async ({page, dialogs}) => {
        await page.evaluate(record => window.Nightscout.client.dataUpdate({sgvs: [], treatments: [], devicestatus: [], profiles: [record]}), unitsProfile('mmol'));
        await page.locator('#boluscalcDrawerToggle').click();
        await page.locator('#bc_bgfrommeter').check();
        await page.locator(unused).fill('');
        await type(page, selector, typed);
        await page.locator(selector).blur(); // touch browsers recalculate on change
        assert.equal(await page.locator('#bc_insulintotal').textContent(), insulin);
        await submit(page, '#boluscalcDrawer button');
        assert.deepEqual(dialogs.map(d => d.type), ['confirm'], JSON.stringify(dialogs));
        const posts = requests.filter(r => r.path === '/api/v1/treatments/');
        assert.equal(posts.length, 1);
        for (const [field, value] of Object.entries(posted)) assert.equal(posts[0].data[field], value, field);
      }, {profile: true, units: 'mmol'});
    });

    it('does not submit a Bolus Wizard dose when ' + selector + ' holds 1,000', async function () {
      await withApp(async ({page, dialogs}) => {
        await page.locator('#boluscalcDrawerToggle').click();
        await page.locator('#bc_bgfrommeter').check();
        await type(page, selector, '1,000');
        await submit(page, '#boluscalcDrawer button');
        assert.deepEqual(dialogs.map(d => d.type), ['alert'], JSON.stringify(dialogs));
        assert.ok(dialogs[0].message.includes('1,000 is not a valid number'), dialogs[0].message);
        assert.equal(requests.filter(r => r.path === '/api/v1/treatments/').length, 0);
      }, {profile: true, units: 'mmol'});
    });
  }

  it('adds half a portion typed as 0,5 to the bolus food list, and refuses 1,000', async function () {
    await withApp(async ({page, dialogs}) => {
      await page.evaluate(() => window.Nightscout.client.dataUpdate({food: [{_id: '000000000000000000000001', type: 'food',
        name: 'Oats', category: 'Owned', subcategory: '', carbs: 10, portion: 25, unit: 'g'}]}));
      await page.locator('#boluscalcDrawerToggle').click();
      await page.locator('#bc_addfromdatabase').click();
      await page.locator('#bc_data').selectOption('0');
      await type(page, '#bc_addportions', '1,000');
      await page.getByRole('dialog').getByRole('button', {name: 'Add', exact: true}).click();
      assert.deepEqual(dialogs.map(d => d.message), ['Portions: 1,000 is not a valid number']);
      assert.equal(await page.locator('#bc_food tr').count(), 0);
      await type(page, '#bc_addportions', '0,5');
      await page.getByRole('dialog').getByRole('button', {name: 'Add', exact: true}).click();
      assert.ok((await page.locator('#bc_food tr').allTextContents())[0].includes('(5.0 g)'));
      assert.equal(await page.locator('#bc_carbs').inputValue(), '5');
    }, {profile: true});
  });

  it('reopens the bolus food picker, rejects zero portions and retains independent selections twice', async function () {
    await withApp(async ({page}) => {
      await page.evaluate(() => {
        window.Nightscout.client.dataUpdate({food: [{_id: '000000000000000000000001', type: 'food',
          name: 'Owned oats', category: 'Owned', subcategory: '', carbs: 10, portion: 25, unit: 'g'}]});
      });
      await page.locator('#boluscalcDrawerToggle').click();
      await page.waitForFunction(() => window.Nightscout.client.sbx.data.food.some(food => food.name === 'Owned oats'));
      const picker = page.locator('#bc_addfooddialog');
      for (let cycle = 0; cycle < 2; cycle++) {
        await page.locator('#bc_addfromdatabase').click();
        await picker.waitFor({state: 'visible'});
        assert.equal(await page.evaluate(() => document.activeElement.id), 'bc_filter_name');
        assert.equal(await page.locator('#bc_addportions').inputValue(), '1');
        await page.locator('#bc_data').selectOption('0');
        await page.locator('#bc_addportions').fill('0');
        await page.getByRole('dialog').getByRole('button', {name: 'Add', exact: true}).click();
        assert.equal(await picker.isVisible(), true, 'Zero portions keep the picker open');
        assert.equal(await page.locator('#bc_food tr').count(), cycle);
        await page.keyboard.press('Escape');
        await picker.waitFor({state: 'hidden'});
        assert.equal(await page.locator('#bc_food tr').count(), cycle, 'Escape adds no food');
        await page.locator('#bc_addfromdatabase').click();
        await picker.waitFor({state: 'visible'});
        assert.equal(await page.locator('#bc_addportions').inputValue(), '1');
        await page.locator('#bc_data').selectOption('0');
        await page.locator('#bc_addportions').fill(String(cycle + 2));
        await page.getByRole('dialog').getByRole('button', {name: 'Add', exact: true}).click();
        await picker.waitFor({state: 'hidden'});
        const rows = await page.locator('#bc_food tr').allTextContents();
        assert.equal(rows.length, cycle + 1);
        assert.ok(rows[0].includes('50.0 g') && rows[0].includes('(20.0 g)'), 'First selection keeps two portions');
        if (cycle) assert.ok(rows[1].includes('75.0 g') && rows[1].includes('(30.0 g)'));
        assert.equal(requests.filter(r => r.method === 'POST' && r.path === '/api/v1/treatments/').length, 0, 'Picking food does not submit treatment');
      }
    }, {profile: true});
  });

  it('uses local timezone date, not UTC, when saving a boluscalc other-time treatment', async function () {
    await withApp(async ({page, dialogs}) => {
      await page.locator('#boluscalcDrawerToggle').click();
      assert.equal(await page.locator('#bc_eventDateValue').inputValue(), '2024-10-26');
      assert.equal(await page.locator('#bc_eventTimeValue').inputValue(), '01:00');
      await page.locator('#bc_bg').fill('100');
      await page.locator('#bc_carbs').fill('10');
      await page.locator('#bc_othertime').check();
      await submit(page, '#boluscalcDrawer button');
      assert.deepEqual(dialogs.map(d => d.type), ['confirm']);
      const posts = requests.filter(r => r.path === '/api/v1/treatments/');
      assert.equal(posts.length, 1);
      const recorded = await page.evaluate(() => window.careportalFixture.posts);
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0].eventType, 'Bolus Wizard');
      assert.equal(recorded[0].eventTimeType, '[object Date]');
      assert.equal(recorded[0].eventTime, '2024-10-25T22:00:00.000Z');
      assert.equal(recorded[0].boluscalc.eventTime, '2024-10-25T22:00:00.000Z');
      assert.notEqual(recorded[0].boluscalc.eventTime, '2024-10-24T22:00:00.000Z');
      assert.equal(posts[0].data.eventType, 'Bolus Wizard');
      assert.equal(new Date(posts[0].data.eventTime).toISOString(), '2024-10-25T22:00:00.000Z');
      assert.equal(posts[0].data.boluscalc.eventTime, '2024-10-25T22:00:00.000Z');
    }, {timezoneId: 'Europe/Moscow', now: '2024-10-26T01:00:00+03:00', profile: true});
  });

  function unitsProfile(units, startDate = '1980-01-01') {
    const schedule = value => [{time: '00:00', timeAsSeconds: 0, value}];
    return {defaultProfile: 'Default', startDate, units, store: {Default: {
      dia: 3, units, basal: schedule(1), carbratio: schedule(10),
      sens: schedule(units === 'mg/dl' ? 54 : 3),
      target_low: schedule(units === 'mg/dl' ? 90 : 5),
      target_high: schedule(units === 'mg/dl' ? 126 : 7)
    }}};
  }

  async function calculateBolus(page, {displayUnits, profiles, eventTime, choice, treatments = [], carbs = '0'}) {
    return page.evaluate(({displayUnits, profiles, eventTime, choice, treatments, carbs}) => {
      const client = window.Nightscout.client, $ = window.$;
      client.settings.units = displayUnits;
      client.dataUpdate({sgvs: [{mgdl: 250, mills: Date.now(), direction: 'Flat', type: 'sgv'}],
        treatments, devicestatus: [], profiles}, true);
      client.boluscalc.prepare();
      if (eventTime) {
        $('#bc_nowtime').prop('checked', false);
        $('#bc_othertime').prop('checked', true);
        $('#bc_eventDateValue').val(window.moment(eventTime).format('YYYY-MM-DD'));
        $('#bc_eventTimeValue').val(window.moment(eventTime).format('HH:mm'));
      }
      if (choice) $('#bc_profile').val(choice);
      $('#bc_bg').val(displayUnits === 'mg/dl' ? '250' : '13.9');
      $('#bc_carbs').val(carbs);
      $('#bc_othercorrection').val('0');
      const record = client.boluscalc.calculateInsulin();
      return {profile: record.profile, isf: record.isf, ic: record.ic,
        low: record.targetBGLow, high: record.targetBGHigh, correction: record.insulinbg,
        insulincarbs: record.insulincarbs, insulin: record.insulin,
        eventTime: record.eventTime.toISOString(), currentUnits: client.sbx.data.profile.getUnits('Default')};
    }, {displayUnits, profiles, eventTime, choice, treatments, carbs});
  }

  function assertBolusUnits(record, displayUnits) {
    assert.equal(record.isf, displayUnits === 'mg/dl' ? 54 : 3);
    assert.equal(record.low, displayUnits === 'mg/dl' ? 90 : 5);
    assert.equal(record.high, displayUnits === 'mg/dl' ? 126 : 7);
    assert.ok(Math.abs(record.correction - 2.3) < 0.001);
  }

  for (const profileUnits of ['mg/dl', 'mmol']) {
    for (const displayUnits of ['mg/dl', 'mmol']) {
      it('calculates with a ' + profileUnits + ' profile on a ' + displayUnits + ' display', async function () {
        await withApp(async ({page}) => {
          const record = await calculateBolus(page, {displayUnits, profiles: [unitsProfile(profileUnits)]});
          assertBolusUnits(record, displayUnits);
        });
      });

      it('uses historical ' + profileUnits + ' units on a ' + displayUnits + ' display after a units change', async function () {
        await withApp(async ({page}) => {
          const eventTime = '2024-10-26T02:00:00.000Z';
          const currentUnits = profileUnits === 'mg/dl' ? 'mmol' : 'mg/dl';
          const profiles = [unitsProfile(currentUnits, '2024-10-26T03:00:00.000Z'),
            unitsProfile(profileUnits, '2024-10-26T01:00:00.000Z')];
          const record = await calculateBolus(page, {displayUnits, profiles, eventTime});
          assert.equal(record.currentUnits, currentUnits);
          assert.equal(record.eventTime, eventTime);
          assertBolusUnits(record, displayUnits);
        });
      });
    }
  }

  for (const choice of ['Default', 'Other']) {
    it('uses the ' + choice + ' profile chosen in the bolus calculator', async function () {
      await withApp(async ({page}) => {
        const profile = unitsProfile('mg/dl');
        profile.store.Other = structuredClone(profile.store.Default);
        profile.store.Other.sens[0].value = 27;
        profile.store.Other.carbratio[0].value = 5;
        const record = await calculateBolus(page, {displayUnits: 'mg/dl', profiles: [profile], choice});
        assert.equal(record.profile, choice);
        assert.equal(record.isf, choice === 'Default' ? 54 : 27);
        assert.equal(record.ic, choice === 'Default' ? 10 : 5);
        assert.ok(Math.abs(record.correction - (choice === 'Default' ? 2.3 : 4.59)) < 0.001);
      });
    });
  }

  // At 04:00 a shift of +2 h reads the schedule at 02:00, before the step at 03:00.
  const hour = 60 * 60 * 1000;
  for (const {name, percentage, timeshift = 0, step, isf, ic, correction, insulincarbs, insulin} of [
    {name: 'Default (150%)', percentage: 150, isf: 36, ic: 6.667, correction: 3.44, insulincarbs: 9, insulin: 12.45},
    {name: 'Default (50%)', percentage: 50, isf: 108, ic: 20, correction: 1.15, insulincarbs: 3, insulin: 4.15},
    {name: 'Default (100%,2h)', percentage: 100, timeshift: 2 * hour, step: true, isf: 54, ic: 10, correction: 2.3, insulincarbs: 6, insulin: 8.3}
  ]) {
    it('applies the active AndroidAPS profile switch ' + name + ' in the bolus calculator', async function () {
      await withApp(async ({page}) => {
        const profile = unitsProfile('mg/dl');
        if (step) {
          profile.store.Default.sens.push({time: '03:00', timeAsSeconds: 10800, value: 27});
          profile.store.Default.carbratio.push({time: '03:00', timeAsSeconds: 10800, value: 5});
        }
        const mills = Date.parse('2024-10-26T03:00:00Z');
        const treatments = [{_id: '000000000000000000000002', eventType: 'Profile Switch', mills,
          created_at: new Date(mills).toISOString(), profile: name,
          profileJson: JSON.stringify(profile.store.Default), percentage, timeshift, duration: 0}];
        const input = {displayUnits: 'mg/dl', profiles: [profile], treatments, carbs: '60'};
        const active = await calculateBolus(page, input);
        assert.ok(active.profile.startsWith(name), active.profile);
        for (const [field, value] of Object.entries({isf, ic, correction, insulincarbs, insulin})) {
          assert.ok(Math.abs(active[field] - value) < 0.001, field + ' ' + active[field]);
        }
        assert.equal(active.low, 90);
        assert.equal(active.high, 126);
        // Another profile chosen by name keeps its own values.
        const named = await calculateBolus(page, {...input, choice: 'Default'});
        assert.equal(named.profile, 'Default');
        assert.equal(named.isf, step ? 27 : 54);
        assert.equal(named.ic, step ? 5 : 10);
      });
    });
  }

  async function checkLoopSubmission(eventType, failure, expectedMessage, mode) {
    await withApp(async ({page, dialogs}) => {
      const aborted = [];
      if (mode === 'connection') {
        await page.route(origin + '/api/v2/notifications/loop', async route => {
          aborted.push({method: route.request().method(), data: Object.fromEntries(new URLSearchParams(route.request().postData()))});
          await route.abort('connectionfailed');
        });
      } else if (mode === 'timeout') {
        loopResponse = {status: 200, body: 'OK', delay: 2000};
        await page.evaluate(() => window.$.ajaxPrefilter(options => {
          if (options.url === '/api/v2/notifications/loop') options.timeout = 1000;
        }));
      } else if (failure) loopResponse = {status: failure.status, body: failure.responseText};
      await page.evaluate(({failure, mode}) => {
        const client = window.Nightscout.client, $ = window.$;
        const loopEvents = client.plugins('loop').getEventTypes({settings: client.settings,
          data: {profile: {data: [{loopSettings: {overridePresets: [{name: 'test-override', symbol: '', duration: 1800}]}}]}}});
        const original = client.plugins.getAllEventTypes;
        client.plugins.getAllEventTypes = function (sbx) {return original.call(client.plugins, sbx).concat(loopEvents);};
        window.careportalFixture.injectedRequests = [];
        if (mode === 'malformed') {
          const ajax = $.ajax;
          // Native XHR responseText is always a string. Retain the two legacy
          // malformed-callback checks at this narrow boundary, not as fake HTTP.
          $.ajax = function (options) {
            if (options.url !== '/api/v2/notifications/loop') return ajax.apply(this, arguments);
            window.careportalFixture.injectedRequests.push({method: options.method, data: options.data});
            return $.Deferred().reject(failure, 'error').promise();
          };
        }
      }, {failure, mode});
      await openCareportal(page);
      await page.locator('#eventType').selectOption(eventType);
      // Preserve the legacy inputs, including fields not shown for this command.
      await page.evaluate(() => {
        const $ = window.$;
        $('#reason').val('test-override'); $('#remoteCarbs').val('10'); $('#remoteBolus').val('1');
      });
      await page.locator('#notes').fill('Keep these notes');
      await page.locator('#enteredBy').fill('Test user');
      await submit(page);
      const state = await page.evaluate(() => ({closed: window.careportalFixture.closed,
        injected: window.careportalFixture.injectedRequests, failures: window.careportalFixture.failures, eventType: window.$('#eventType').val(),
        notes: window.$('#notes').val(), enteredBy: window.$('#enteredBy').val(),
        carbs: window.$('#remoteCarbs').val(), bolus: window.$('#remoteBolus').val()}));
      const sent = mode === 'malformed' ? state.injected : mode === 'connection' ? aborted : requests.filter(r => r.path === '/api/v2/notifications/loop');
      assert.equal(sent.length, 1);
      assert.equal(sent[0].method, 'POST');
      assert.equal(sent[0].data.eventType, eventType);
      if (mode === 'timeout' || mode === 'connection') {
        assert.deepEqual(state.failures, [{status: 0, textStatus: mode === 'timeout' ? 'timeout' : 'error'}]);
      } else if (failure && mode !== 'malformed') {
        assert.deepEqual(state.failures, [{status: failure.status, textStatus: 'error'}]);
      } else assert.deepEqual(state.failures, []);
      assert.equal(dialogs.filter(d => d.type === 'confirm').length, 1);
      if (failure || mode) {
        assert.deepEqual(dialogs.filter(d => d.type === 'alert').map(d => d.message), ['Error: ' + expectedMessage]);
        assert.deepEqual(state.closed, []);
        assert.equal(state.eventType, eventType);
        assert.equal(state.notes, 'Keep these notes');
        assert.equal(state.enteredBy, 'Test user');
        if (eventType === 'Remote Carbs Entry') assert.equal(state.carbs, '10');
        if (eventType === 'Remote Bolus Entry') assert.equal(state.bolus, '1');
      } else {
        assert.deepEqual(dialogs.filter(d => d.type === 'alert'), []);
        assert.deepEqual(state.closed, ['#treatmentDrawer']);
      }
    });
  }

  for (const [eventType, reason] of [
    ['Temporary Override', 'Loop notification failed: LOOP_APNS_KEY not set.'],
    ['Temporary Override Cancel', 'Loop notification failed: Could not find deviceToken in loopSettings.'],
    ['Remote Carbs Entry', 'Loop remote carbs failed. Incorrect carbs entry: '],
    ['Remote Bolus Entry', 'APNs delivery failed: InvalidProviderToken']
  ]) {
    it('shows the actionable failure and preserves the form for ' + eventType, async function () {
      const message = require('../../lib/api2/loop-notification-errors')(reason);
      await checkLoopSubmission(eventType, {status: 500, responseText: message}, message);
    });
  }
  for (const eventType of ['Temporary Override', 'Temporary Override Cancel', 'Remote Carbs Entry', 'Remote Bolus Entry']) {
    it('keeps an empty error response from being treated as success for ' + eventType, async function () {
      await checkLoopSubmission(eventType, {status: 500, responseText: ''}, emptyFailureMessage);
    });
  }
  for (const responseText of [undefined, {}, '   \n  ']) {
    it('shows a fallback for an unusable error body: ' + JSON.stringify(responseText), async function () {
      await checkLoopSubmission('Remote Carbs Entry', {status: 502, responseText}, emptyFailureMessage, typeof responseText === 'string' ? undefined : 'malformed');
    });
  }
  it('explains uncertain delivery after a connection failure and preserves the bolus form', async function () {
    await checkLoopSubmission('Remote Bolus Entry', undefined, connectionFailureMessage, 'connection');
  });
  it('explains uncertain delivery after a timeout and preserves the carbs form', async function () {
    await checkLoopSubmission('Remote Carbs Entry', undefined, connectionFailureMessage, 'timeout');
  });
  for (const status of [401, 403]) {
    for (const responseText of ['', JSON.stringify({status, message: 'Unauthorized'})]) {
      it('explains HTTP ' + status + ' authorization failures with body ' + JSON.stringify(responseText), async function () {
        await checkLoopSubmission('Temporary Override', {status, responseText}, authorizationFailureMessage);
      });
    }
  }
  it('closes the form after a successful Loop remote command without an error alert', async function () {
    await checkLoopSubmission('Temporary Override Cancel');
  });
});
