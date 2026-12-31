'use strict';

const express = require('express');
const { IMAGE_TYPES, MAX_IMAGE_BYTES } = require('../../server/meal-captures');

function configure(app, wares, ctx) {
  const api = express.Router();
  const credentials = { requireCredentials: true };
  const canView = ctx.authorization.isPermitted('api:meal-captures:view', credentials);
  const canCreate = ctx.authorization.isPermitted('api:meal-captures:create', credentials);
  const canDelete = ctx.authorization.isPermitted('api:meal-captures:delete', credentials);
  const parseImage = wares.bodyParser.raw({
    type: IMAGE_TYPES,
    limit: MAX_IMAGE_BYTES,
    inflate: false
  });

  api.use(wares.sendJSONStatus);
  api.use(function mealCaptureHeaders(req, res, next) {
    res.set('Cache-Control', 'private, no-store');
    if (!app.enabled('api')) return res.sendJSONStatus(res, 401, 'Unauthorized', 'API access is disabled');
    next();
  });

  function handle(action) {
    return async function handleCapture(req, res) {
      try {
        await action(req, res);
      } catch (error) {
        if (error.status === 400 || error.status === 409 || error.status === 413 || error.status === 415) {
          return res.sendJSONStatus(res, error.status, 'Invalid meal capture', error.message);
        }
        console.error('Meal capture storage error', error);
        return res.sendJSONStatus(res, 500, 'Storage error', 'Unable to access meal capture storage');
      }
    };
  }

  function notFound(res) {
    return res.sendJSONStatus(res, 404, 'Meal capture not found');
  }

  api.put('/meal-captures/:id', canCreate, parseImage, handle(async function upload(req, res) {
    const contentType = (req.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
    if (!IMAGE_TYPES.includes(contentType)) {
      return res.sendJSONStatus(res, 415, 'Unsupported photo type', 'Use JPEG, PNG or WebP');
    }

    const result = await ctx.mealCaptures.put(req.params.id, req.body, contentType,
      req.get('X-Food-Weight-Grams'), req.get('X-Captured-At'));
    res.status(result.created ? 201 : 200).json(result.capture);
  }));

  api.get('/meal-captures', canView, handle(async function list(req, res) {
    const requested = req.query.count ?? '20';
    const count = typeof requested === 'string' && /^\d+$/.test(requested) ? Number(requested) : NaN;
    if (!Number.isSafeInteger(count) || count < 1 || count > 100) {
      return res.sendJSONStatus(res, 400, 'Invalid count', 'Request 1 to 100 meal captures');
    }
    res.json(await ctx.mealCaptures.list(count));
  }));

  api.get('/meal-captures/:id', canView, handle(async function get(req, res) {
    const capture = await ctx.mealCaptures.get(req.params.id);
    if (!capture) return notFound(res);
    res.json(capture);
  }));

  api.get('/meal-captures/:id/photo', canView, handle(async function photo(req, res) {
    const original = await ctx.mealCaptures.photo(req.params.id);
    if (!original) return notFound(res);
    res.set('X-Content-Type-Options', 'nosniff');
    res.type(original.contentType).send(original.photo);
  }));

  api.delete('/meal-captures/:id', canDelete, handle(async function remove(req, res) {
    if (!await ctx.mealCaptures.remove(req.params.id)) return notFound(res);
    res.status(204).end();
  }));

  api.use(function invalidImageBody(error, req, res, next) {
    if (error.status === 413) return res.sendJSONStatus(res, 413, 'Photo exceeds 8 MiB');
    if (error.status === 415) return res.sendJSONStatus(res, 415, 'Unsupported image encoding');
    if (error.status === 400) return res.sendJSONStatus(res, 400, 'Unable to read image body');
    next(error);
  });

  return api;
}

module.exports = configure;
