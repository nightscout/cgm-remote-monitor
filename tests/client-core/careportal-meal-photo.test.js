'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { createSecureDOM } = require('../fixtures/secure-jsdom');
const jquery = require('jquery');
const moment = require('moment');
const events = require('../../lib/plugins/careportal')().getEventTypes();
const html = fs.readFileSync(path.resolve(__dirname, '../../views/index.html'), 'utf8');
const adapter = path.resolve(__dirname, '../../lib/client/careportal.js');
const headers = { 'api-secret': 'test-token' };
const photoRoute = /^\/api\/v1\/meal-captures\/([0-9a-f-]{36})$/;

describe('CarePortal meal photos', function () {
  let env;
  let $;
  let requests;
  let alerts;
  let closes;

  beforeEach(function () {
    env = createSecureDOM(html);
    $ = jquery(env.window);
    requests = [];
    alerts = [];
    closes = 0;
    env.window.confirm = () => true;
    env.window.alert = message => alerts.push(message);
    $.ajax = options => {
      const result = $.Deferred();
      requests.push({ options, result });
      return result.promise();
    };
    const client = {
      settings: { units: 'mg/dl' },
      translate: text => text,
      ctx: { moment: () => moment.utc('2026-12-30T13:40:00Z') },
      plugins: { getAllEventTypes: () => events },
      headers: () => headers,
      browserUtils: { closeDrawer: () => { closes++; } }
    };
    const baseRequire = createRequire(adapter);
    const context = {
      module: { exports: {} },
      require: name => name === 'js-storage' ? { localStorage: { get () {}, set () {} } } : baseRequire(name),
      window: env.window,
      document: env.window.document,
      crypto: env.window.crypto,
      FileReader: env.window.FileReader,
      alert: env.window.alert,
      console
    };
    vm.runInNewContext(fs.readFileSync(adapter, 'utf8'), context, { filename: adapter });
    context.module.exports(client, $).prepareEvents();
  });

  afterEach(function () { env.cleanup(); });

  function attachPhoto (eventType = 'Meal Bolus') {
    $('#eventType').val(eventType).trigger('change');
    $('#foodWeightGrams').val('142.25');
    const file = new env.window.File(['original image bytes'], 'meal.png', { type: 'image/png' });
    Object.defineProperty($('#mealPhoto')[0], 'files', { value: [file], configurable: true });
    $('#mealPhoto').trigger('change');
    return file;
  }

  function submit () {
    $('#treatmentSubmit').trigger('click');
  }

  function captureId (record) {
    return record.options.url.match(photoRoute)[1];
  }

  function treatmentBody (record) {
    const data = record.options.data;
    return typeof data === 'string' ? JSON.parse(data) : data;
  }

  it('saves the original photo before an ordinary carb entry, with scale grams in their own field', async function () {
    const file = attachPhoto();
    $('#carbsGiven').val('17');
    submit();
    const upload = requests[0];
    const id = captureId(upload);
    assert.equal(upload.options.method, 'PUT');
    assert.equal(upload.options.data, file);
    assert.equal(upload.options.processData, false);
    assert.equal(upload.options.contentType, file.type);
    assert.equal(upload.options.headers['api-secret'], headers['api-secret']);
    assert.equal(Number(upload.options.headers['X-Food-Weight-Grams']), 142.25);
    assert.equal(requests.length, 1);
    assert.equal(closes, 0);

    upload.result.resolve({ id, foodWeightGrams: 142.25 });
    await new Promise(resolve => setTimeout(resolve));
    const treatment = requests[1];
    assert.equal(treatment.options.method, 'POST');
    assert.equal(treatment.options.url, '/api/v1/treatments/');
    const data = treatmentBody(treatment);
    assert.equal(data.mealCaptureId, id);
    assert.equal(data.foodWeightGrams, 142.25);
    assert.equal(Number(data.carbs), 17);
    assert.equal(closes, 0);
    treatment.result.resolve([]);
    await new Promise(resolve => setTimeout(resolve));
    assert.equal(closes, 1);
  });

  it('keeps a Note draft after an upload error and retries with the same capture ID', async function () {
    attachPhoto('Note');
    $('#notes').val('Lunch');
    submit();
    const first = requests[0];
    first.result.reject({ status: 503 });
    await new Promise(resolve => setTimeout(resolve));
    assert.equal(closes, 0);
    assert.equal(requests.length, 1);
    assert.equal($('#notes').val(), 'Lunch');
    assert.equal(alerts.length, 1);

    submit();
    assert.equal(captureId(requests[1]), captureId(first));
    requests[1].result.resolve({ id: captureId(first) });
    await new Promise(resolve => setTimeout(resolve));
    const data = treatmentBody(requests[2]);
    assert.equal(data.eventType, 'Note');
    assert.equal(data.notes, 'Lunch');
    assert.ok(!data.carbs);
    requests[2].result.resolve([]);
  });

  it('retries a failed treatment write with the same capture and treatment IDs', function () {
    attachPhoto();
    submit();
    const id = captureId(requests[0]);
    requests[0].result.resolve({ id });
    const original = treatmentBody(requests[1]);
    requests[1].result.reject({ status: 503 });
    assert.equal(closes, 0);
    assert.equal(alerts.length, 1);

    submit();
    assert.equal(captureId(requests[2]), id);
    requests[2].result.resolve({ id });
    const retry = treatmentBody(requests[3]);
    assert.ok(original.identifier);
    assert.equal(retry.identifier, original.identifier);
    assert.equal(retry.mealCaptureId, id);
    assert.equal(closes, 0);
    requests[3].result.resolve([]);
    assert.equal(closes, 1);
  });

  it('sends a weight-only carb correction through the ordinary treatment path', function () {
    $('#eventType').val('Carb Correction').trigger('change');
    $('#foodWeightGrams').val('56.75');
    $('#carbsGiven').val('5');
    submit();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].options.url, '/api/v1/treatments/');
    const data = treatmentBody(requests[0]);
    assert.equal(data.foodWeightGrams, 56.75);
    assert.equal(Number(data.carbs), 5);
    assert.equal(data.mealCaptureId, undefined);
    requests[0].result.resolve([]);
  });
});
