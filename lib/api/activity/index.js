'use strict';

var consts = require('../../constants');
var writeIntent = require('../../storage/write-intent');
var moment = require('moment');
var objectIdValidation = require('../shared/objectid-validation');
var writePayload = require('../shared/write-payload');
var batchReply = require('../shared/batch-reply');
var sendQueryValidationError = require('../shared/query-error');
var logPrivacy = require('../../server/log-privacy');

function configure(app, wares, ctx, env) {
    function port () {
        return ctx.storagePorts && ctx.storagePorts.resolve({ logical: 'activity', source: 'v1/internal' });
    }
    function storageError (err, res) {
        const injected = port();
        return injected && typeof injected.storageError === 'function' && injected.storageError(err, res) === true;
    }
    function validateSubmission (docs, res) {
        const injected = port();
        if (!injected || typeof injected.validateCreate !== 'function') return true;
        try {
            docs.forEach(injected.validateCreate);
            return true;
        } catch (err) {
            if (!storageError(err, res)) res.sendJSONStatus(res, consts.HTTP_INTERNAL_ERROR, 'Storage Error');
            return false;
        }
    }
    // DEBUG_LOGGING adds the records to these lines (BF-193).
    var debug = logPrivacy.debugLogging(env);
    var express = require('express')
        , api = express.Router();

    api.use(wares.compression());
    // text body types get handled as raw buffer stream
    api.use(wares.rawParser);
    // json body types get handled as parsed json
    api.use(wares.bodyParser.json({
      limit: '50Mb'
    }));
    // also support url-encoded content-type
    api.use(wares.urlencodedParser);
    // invoke common middleware
    api.use(wares.sendJSONStatus);

    api.use(ctx.authorization.isPermitted('api:activity:read'));

    // List activity data available
    api.get('/activity', function(req, res) {
        var ifModifiedSince = req.get('If-Modified-Since');
        ctx.activity.list(req.query, function(err, results) {
            // On a failed read `results` is null. This callback runs inside a
            // promise handler, so reading it would throw an unhandled rejection
            // and end the process: answer every error here instead.
            if (err) {
                if (storageError(err, res)) return;
                if (sendQueryValidationError(res, err)) return;
                console.error('Error reading activity', err);
                return res.sendJSONStatus(res, consts.HTTP_INTERNAL_ERROR, 'Internal Server Error');
            }

            var d1 = null;

            results.forEach(function clean(t) {

                var d2 = null;

                if (Object.prototype.hasOwnProperty.call(t, 'created_at')) {
                  d2 = new Date(t.created_at);
                } else {
                  if (Object.prototype.hasOwnProperty.call(t, 'timestamp')) {
                    d2 = new Date(t.timestamp);
                  }
                }

                if (d2 == null) { return; }

                if (d1 == null || d2.getTime() > d1.getTime()) {
                    d1 = d2;
                }            });

            if (d1 != null) res.setHeader('Last-Modified', d1.toUTCString());

            if (ifModifiedSince && d1.getTime() <= moment(ifModifiedSince).valueOf()) {
                res.status(304).send({
                    status: 304
                    , message: 'Not modified'
                    , type: 'internal'
                });
                return;
            } else {
                return res.json(results);
            }
        });
    });

    function config_authed(app, api, wares, ctx) {
        function post_response(req, res) {
            var normalized = writePayload.normalize(req.body);
            if (normalized.error === 'size') {
                return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST,
                    'Too many activity records', 'Maximum records per request: ' + writePayload.MAX_BATCH_ITEMS);
            }
            if (normalized.error) {
                return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST,
                    'Invalid activity payload', 'Expected an object or array of objects');
            }
            var activity = normalized.documents;

            // The opt-in to per-item results (Nightscout-Write-Results: items,
            // or ?results=items): a non-hex _id then refuses its item, not the
            // batch.
            var wanted = batchReply.requested(req);
            if (wanted && wanted.error) return batchReply.sendRequestError(res, wanted);
            var optIn = Boolean(wanted && wanted.optIn);

            // Validate _id fields before storage (return 400 on invalid)
            var invalid = optIn ? null : objectIdValidation.findInvalidId(activity);
            if (invalid) {
                return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST,
                    'Invalid _id format', 'Must be 24-character hex string or omit for auto-generation. Got: ' + String(invalid.id));
            }

            // ID-BATCH (R1): one slot per submitted record, built by index
            // from the refusals made here and the storage's answer for the
            // records written (lib/api/shared/batch-reply.js).
            var batch = batchReply.plan(activity, { env: env, optIn: optIn, noun: 'activity', objectId: true });
            var replyOpts = { optIn: optIn, noun: 'activity' };
            function reply (created) {
                batchReply.send(res, batchReply.build(batch, created || [], replyOpts), replyOpts);
            }
            if (batch.accepted.length === 0 && batch.n > 0) return reply([]);
            if (!validateSubmission(batch.accepted, res)) return;

            ctx.activity.create(batch.accepted, function(err, created) {
                if (err) {
                    if (storageError(err, res)) return;
                    console.log('Error adding activity data', err);
                    res.sendJSONStatus(res, consts.HTTP_INTERNAL_ERROR, 'Mongo Error', err);
                } else {
                    console.log('Activity measure created');
                    reply(created);
                }
            });
        }

        api.post('/activity/', ctx.authorization.isPermitted('api:activity:create'), post_response);

        api.delete('/activity/:_id', ctx.authorization.isPermitted('api:activity:delete'), function(req, res) {
            // Validate _id parameter
            if (!objectIdValidation.isValidObjectId(req.params._id)) {
                return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST,
                    'Invalid _id format', 'Must be 24-character hex string. Got: ' + String(req.params._id));
            }
            ctx.activity.remove(req.params._id, function(err) {
                if (err && ctx.storagePorts) {
                    if (storageError(err, res)) return;
                    return res.sendJSONStatus(res, consts.HTTP_INTERNAL_ERROR, 'Storage Error');
                }
                res.json({});
            });
        });

        // update record
        api.put('/activity/', ctx.authorization.isPermitted('api:activity:update'), function(req, res) {
            if (!writePayload.isDocument(req.body)) {
                return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST,
                    'Invalid activity payload', 'Expected an object');
            }
            var data = req.body;

            // Validate _id if provided
            if (!objectIdValidation.isValidObjectId(data._id)) {
                return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST,
                    'Invalid _id format', 'Must be 24-character hex string. Got: ' + String(data._id));
            }

            const shapeMessage = batchReply.shapeRefusalMessage('activity', data);
            if (shapeMessage) return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST, shapeMessage);
            if (!validateSubmission([data], res)) return;
            ctx.activity.save(data, function(err, created) {
                if (writeIntent.isDeletedRecord(err)) {
                    // on-deleted (ID-Q3, WRITE_DELETED_EDIT=refuse): nothing was written.
                    res.sendJSONStatus(res, consts.HTTP_GONE, err.message);
                } else if (writeIntent.isIdentifierConflict(err)) {
                    // identifier-held (ID-RULE1-EDIT): nothing was written.
                    res.sendJSONStatus(res, consts.HTTP_CONFLICT, err.message);
                } else if (err) {
                    if (storageError(err, res)) return;
                    res.sendJSONStatus(res, consts.HTTP_INTERNAL_ERROR, 'Mongo Error', err);
                    console.log('Error saving activity');
                    console.log(err);
                } else {
                    res.json(created);
                    console.log('Activity measure saved', logPrivacy.recordForLog(data, { collection: 'activity', debug: debug }));
                }
            });
        });
    }

    if (app.enabled('api') && app.enabled('careportal')) {
        config_authed(app, api, wares, ctx);
    }

    return api;
}

module.exports = configure;
