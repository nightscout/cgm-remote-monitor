'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const api = require('../lib/api');
const boot = require('../lib/server/bootevent');
const createEnv = require('../lib/server/env');

const route = '/api/v1/meal-captures';
const apiSecret = 'this is my long pass phrase';
const secretHash = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO/aUB0AAAAASUVORK5CYII=', 'base64');
const capturedAt = '2026-12-30T13:40:00.000Z';

describe('Meal capture API', function () {
  this.timeout(15000);
  let app;
  let ctx;
  let env;
  let uploader;
  const createdIds = [];

  function admin (req) {
    return req.set('api-secret', secretHash);
  }

  function upload (id) {
    return request(app).put(`${route}/${id}`).type('image/png');
  }

  function newId () {
    const id = randomUUID();
    createdIds.push(id);
    return id;
  }

  before(async function () {
    const previousSecret = process.env.API_SECRET;
    process.env.API_SECRET = apiSecret;
    try {
      env = createEnv();
    } finally {
      if (previousSecret === undefined) delete process.env.API_SECRET;
      else process.env.API_SECRET = previousSecret;
    }
    env.settings.authDefaultRoles = 'readable';
    env.settings.authFailDelay = 0;
    env.settings.enable = ['careportal', 'api'];
    ctx = await new Promise(resolve => boot(env, require('../lib/language')()).boot(resolve));
    app = express();
    app.use('/api/v1', api(env, ctx));

    const storage = ctx.authorization.storage;
    const name = 'meal-capture-test-' + randomUUID();
    await new Promise((resolve, reject) => {
      storage.createSubject({ name, roles: ['meal-capture-upload'] }, err => {
        if (err) reject(err);
        else resolve();
      });
    });
    uploader = storage.subjects.find(subject => subject.name === name);
  });

  after(async function () {
    if (!app) return;
    for (const id of createdIds) {
      await admin(request(app).delete(`${route}/${id}`)).expect(res => {
        assert.ok([204, 404].includes(res.status));
      });
    }
    if (uploader) {
      await new Promise((resolve, reject) => {
        ctx.authorization.storage.removeSubject(uploader._id, err => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
  });

  it('stores the original bytes and scale reading without creating a treatment', async function () {
    const treatments = ctx.store.collection(env.treatments_collection);
    const treatmentCount = await treatments.countDocuments();
    const id = newId();
    const expected = { id, capturedAt, contentType: 'image/png', size: png.length, foodWeightGrams: 142.25 };

    const saved = await upload(id)
      .set('api-secret', uploader.accessToken)
      .set('X-Food-Weight-Grams', '142.25')
      .set('X-Captured-At', '2026-12-30T08:40:00-05:00')
      .send(png)
      .expect(201);
    assert.deepEqual(saved.body, expected);
    assert.equal(await treatments.countDocuments(), treatmentCount);

    const metadata = await admin(request(app).get(`${route}/${id}`)).expect(200);
    assert.deepEqual(metadata.body, expected);
    const list = await admin(request(app).get(route)).expect(200);
    assert.deepEqual(list.body.find(record => record.id === id), expected);

    const photo = await admin(request(app).get(`${route}/${id}/photo`))
      .expect('Content-Type', /^image\/png/)
      .expect('Cache-Control', /no-store/)
      .expect('X-Content-Type-Options', 'nosniff')
      .expect(200);
    assert.deepEqual(photo.body, png);
  });

  it('reuses a capture on retry and keeps the first recording if the same ID changes', async function () {
    const id = newId();
    const first = await admin(upload(id)).send(png).expect(201);
    assert.equal(first.body.foodWeightGrams, undefined);
    assert.ok(Number.isFinite(Date.parse(first.body.capturedAt)));

    const retry = await admin(upload(id)).send(png).expect(200);
    assert.deepEqual(retry.body, first.body);
    await admin(upload(id)).set('X-Food-Weight-Grams', '2').send(png).expect(409);
    const saved = await admin(request(app).get(`${route}/${id}`)).expect(200);
    assert.deepEqual(saved.body, first.body);
  });

  it('requires authentication even on a public site and restricts deletion', async function () {
    const id = newId();
    await upload(id).send(png).expect(401);
    await admin(upload(id)).send(png).expect(201);
    for (const path of [route, `${route}/${id}`, `${route}/${id}/photo`]) {
      await request(app).get(path).expect(401);
    }
    await request(app).get(`${route}/${id}/photo`)
      .set('api-secret', uploader.accessToken)
      .expect(401);
    await request(app).delete(`${route}/${id}`)
      .set('api-secret', uploader.accessToken)
      .expect(401);
    await admin(request(app).delete(`${route}/${id}`)).expect(204);
    await admin(request(app).get(`${route}/${id}/photo`)).expect(404);
  });

  it('rejects invalid capture IDs, metadata, and non-raster uploads', async function () {
    const id = newId();
    await admin(upload('not-a-uuid')).send(png).expect(400);
    await admin(upload(id)).set('X-Food-Weight-Grams', '-142').send(png).expect(400);
    await admin(upload(id)).set('X-Captured-At', '2026-12-30T13:40:00').send(png).expect(400);
    await admin(upload(id)).type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg"/>').expect(415);
    await admin(upload(id)).send(Buffer.from('this is not a PNG')).expect(415);
    await admin(upload(id)).send(Buffer.alloc(8 * 1024 * 1024 + 1)).expect(413);
    await admin(request(app).get(`${route}/${id}`)).expect(404);
  });
});
