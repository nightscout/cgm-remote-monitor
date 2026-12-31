'use strict';

const crypto = require('node:crypto');
const moment = require('moment');

const COLLECTION = 'meal_captures';
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ZONED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d\d\d|\.\d\d|\.\d)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const DECIMAL_WEIGHT = /^[\d.][\d.eE+-]*$/;

function invalid(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function captureId(id) {
  if (typeof id !== 'string' || !UUID_V4.test(id)) invalid(400, 'Capture ID must be a UUID v4');
  return id.toLowerCase();
}

function imageMatchesType(bytes, contentType) {
  switch (contentType) {
    case 'image/jpeg':
      return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'image/png':
      return bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
    case 'image/webp':
      return bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF'
        && bytes.toString('latin1', 8, 12) === 'WEBP';
    default:
      return false;
  }
}

function normalize(id, bytes, contentType, weight, time) {
  const _id = captureId(id);
  if (!Buffer.isBuffer(bytes) || !bytes.length) invalid(400, 'A photo is required');
  if (bytes.length > MAX_IMAGE_BYTES) invalid(413, 'Photo exceeds 8 MiB');
  if (!imageMatchesType(bytes, contentType)) invalid(415, 'Expected matching JPEG, PNG or WebP image bytes');

  let foodWeightGrams;
  if (weight !== undefined) {
    foodWeightGrams = Number(weight);
    if (!DECIMAL_WEIGHT.test(weight) || !Number.isFinite(foodWeightGrams)) {
      invalid(400, 'Food weight must be a non-negative number in grams');
    }
  }

  let capturedAt;
  if (time !== undefined) {
    if (!ZONED_TIME.test(time)) invalid(400, 'Capture time must be ISO 8601 with a time zone');
    const parsed = moment.parseZone(time, moment.ISO_8601, true);
    if (!parsed.isValid()) invalid(400, 'Capture time is invalid');
    capturedAt = parsed.toISOString();
  }

  // Hash the submitted time, not the fallback assigned on first upload, so
  // replaying a request with no time keeps its original capture time.
  const payloadHash = crypto.createHash('sha256')
    .update(JSON.stringify([contentType, foodWeightGrams, capturedAt]))
    .update(bytes)
    .digest('hex');
  const doc = {
    _id,
    capturedAt: capturedAt || new Date().toISOString(),
    contentType,
    size: bytes.length,
    payloadHash,
    photo: bytes
  };
  if (foodWeightGrams !== undefined) doc.foodWeightGrams = foodWeightGrams;
  return doc;
}

function metadata(doc) {
  const result = {
    id: doc._id,
    capturedAt: doc.capturedAt,
    contentType: doc.contentType,
    size: doc.size
  };
  if (doc.foodWeightGrams !== undefined) result.foodWeightGrams = doc.foodWeightGrams;
  return result;
}

function storage(env, ctx) {
  const reserved = ['entries_collection', 'treatments_collection', 'devicestatus_collection',
    'profile_collection', 'settings_collection', 'food_collection', 'activity_collection'];
  if (reserved.some(function usesCaptureCollection(name) { return env[name] === COLLECTION; })) {
    throw new Error(COLLECTION + ' is reserved for private meal captures');
  }
  const indexedFields = [{ capturedAt: -1, _id: -1 }];
  const metadataProjection = { photo: 0, payloadHash: 0 };

  function collection() {
    return ctx.store.collection(COLLECTION);
  }

  async function put(id, bytes, contentType, weight, time) {
    const doc = normalize(id, bytes, contentType, weight, time);
    try {
      await collection().insertOne(doc);
      return { created: true, capture: metadata(doc) };
    } catch (error) {
      if (error.code !== 11000) throw error;
      const previous = await collection().findOne({ _id: doc._id }, { projection: { photo: 0 } });
      if (!previous || previous.payloadHash !== doc.payloadHash) {
        invalid(409, 'Capture ID already exists with different data');
      }
      return { created: false, capture: metadata(previous) };
    }
  }

  async function list(count) {
    const docs = await collection().find({}, { projection: metadataProjection })
      .sort({ capturedAt: -1, _id: -1 }).limit(count).toArray();
    return docs.map(metadata);
  }

  async function get(id) {
    const doc = await collection().findOne({ _id: captureId(id) }, { projection: metadataProjection });
    return doc && metadata(doc);
  }

  async function photo(id) {
    return collection().findOne({ _id: captureId(id) }, {
      projection: { _id: 0, contentType: 1, photo: 1 },
      promoteBuffers: true
    });
  }

  async function remove(id) {
    const result = await collection().deleteOne({ _id: captureId(id) });
    return result.deletedCount === 1;
  }

  return { collection, indexedFields, put, list, get, photo, remove };
}

module.exports = storage;
module.exports.IMAGE_TYPES = IMAGE_TYPES;
module.exports.MAX_IMAGE_BYTES = MAX_IMAGE_BYTES;
