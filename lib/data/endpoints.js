'use strict';

var moment = require('moment');
var consts = require('../constants');

function get_time_spec (spec) {
  return moment(spec).toDate();
}

function ddata_at (at, ctx, callback) {
  var ddata = ctx.ddata.clone( );
  if (Math.abs(at - ddata.lastUpdated) < 1000 * 60 * 5) {
    return callback(null, ctx.ddata);
  }
  ctx.dataloader.update(ddata, {lastUpdated: at, frame: true}, function (err) {
    // console.log('results', err, result);
    // console.log('ddata', ddata);
    callback(err, ddata);
  });
}
function get_ddata (req, res, next) {
  ddata_at(req.at.getTime( ), req.ctx, function (err, data) {
    res.data = data;
    // console.log('fetched results', err, data);
    console.error(err);
    next(err);
  });
}

function ensure_at (req, res, next) {
  if (!req.at) {
    req.at = new Date( );
  }
  next( );
}

// The bundle holds collections that each have their own read permission on
// API v1. entries and treatments are required by the route; every other
// record collection is emptied (same keys, same shape) unless the caller
// holds that collection's read permission.
const GATED_COLLECTIONS = {
  profiles: 'api:profile:read'
  , devicestatus: 'api:devicestatus:read'
  , food: 'api:food:read'
  , activity: 'api:activity:read'
};

function resolve_read_scope (req, res, next) {
  const authorization = req.ctx.authorization;
  authorization.resolveWithRequest(req, function (err, permissions) {
    if (err) { return next(err); }
    const shiros = permissions && permissions.shiros;
    req.withheld = Object.keys(GATED_COLLECTIONS).filter(function (key) {
      return !authorization.checkMultiple(GATED_COLLECTIONS[key], shiros);
    });
    next( );
  });
}

function format_result (req, res, next) {
  let body = res.data;
  if (req.withheld && req.withheld.length) {
    // never mutate ctx.ddata: ddata_at may hand back the shared object
    body = Object.assign({}, body);
    req.withheld.forEach(function (key) { body[key] = []; });
  }
  res.json(body);
  next( );
}

/**
  * @method configure
  * Configure the ddata endpoints module, given an existing express app, common
  * middlewares, and the global app's `ctx`.
  * @param Express app  The express app we'll mount onto.
  * @param Object ctx The global ctx with all modules, storage, and event buses
  * configured.
  */

function configure (app, ctx) {
  // default storage biased towards entries.
  // var entries = ctx.entries;
  var express = require('express'),
      api = express.Router( )
    ;

  api.param('at', function (req, res, next, at) {
    req.at = get_time_spec(at);
    if (isNaN(req.at.getTime( ))) {
      return res.status(consts.HTTP_BAD_REQUEST).json({
        status: consts.HTTP_BAD_REQUEST,
        message: 'Bad Request',
        description: 'at must be a date and time'
      });
    }
    next( );
  });

  api.use(function (req, res, next) {
    req.ctx = ctx;
    next( );
  });

  api.use(ctx.authorization.isPermitted('api:entries:read'),
    ctx.authorization.isPermitted('api:treatments:read'));
  api.get('/at{/:at}', ensure_at, resolve_read_scope, get_ddata, format_result);

  return api;
}

// expose module
module.exports = configure;
