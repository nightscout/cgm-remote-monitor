'use strict';

var consts = require('../constants');

function configure (app, wares, ctx) {
  var express = require('express')
    , api = express.Router( )
    ;

  // Applying these parsers to the parent app would cap later routers
  // (including food and activity) at the callback's 100 KB limit.
  api.use(express.urlencoded({extended: true}));
  api.use(express.json());

  // Receipts can expire, be cancelled, or be lost on restart. A callback for one no longer held is a no-op,
  // not a server failure: return 200 so Pushover does not retry it.
  api.post('/notifications/pushovercallback', async function callback (req, res) {
    await ctx.pushnotify.pushoverAck(req.body);
    res.sendStatus(consts.HTTP_OK);
  });

  if (app.enabled('api')) {
    // A GET that changes state: a human cookie needs same-origin evidence.
    api.get('/notifications/ack', ctx.authorization.isPermitted('notifications:*:ack', { stateChanging: true }), async function acknowledge (req, res) {
      const { level, group = 'default', time, eventName } = req.query;
      const accepted = await ctx.notifications.ackFromClient(level, group, time, eventName);
      if (accepted === null) return res.sendStatus(503);
      res.sendStatus(accepted ? consts.HTTP_OK : consts.HTTP_BAD_REQUEST);
    });
  }

  return api;
}
module.exports = configure;
