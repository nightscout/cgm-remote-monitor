'use strict';

var consts = require('../constants');

function configure (app, wares, ctx) {
  var express = require('express')
    , api = express.Router( )
    ;

  // Pushover posts its callback form-encoded. These parsers belong to this route: on the shared v1 app
  // they ran ahead of every router mounted after this one (activity, food, alexa, googlehome) with
  // body-parser's 100 KB default, and refused uploads those routers accept.
  // Receipts can expire, be cancelled, or be lost on restart. A callback for one no longer held is a no-op,
  // not a server failure: return 200 so Pushover does not retry it.
  api.post('/notifications/pushovercallback', express.urlencoded({extended : true}), express.json(), function (req, res) {
    ctx.pushnotify.pushoverAck(req.body);
    res.sendStatus(consts.HTTP_OK);
  });

  if (app.enabled('api')) {
    // Create and store new sgv entries
    api.get('/notifications/ack', ctx.authorization.isPermitted('notifications:*:ack'), function (req, res) {
      var level = Number(req.query.level);
      var group = req.query.group || 'default';
      var time = req.query.time && Number(req.query.time);
      console.info('got api ack, level: ', level, ', time: ', time, ', query: ', req.query);
      ctx.notifications.ack(level, group, time, true);
      res.sendStatus(consts.HTTP_OK);
    });
  }

  return api;
}
module.exports = configure;
