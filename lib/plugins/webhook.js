'use strict';

// ==================================================================
// NIGHTSCOUT PLUGIN: Webhook Notifier
// ==================================================================
// Sends an HTTP POST webhook to a local server whenever a NEW SGV
// (glucose) value is available in Nightscout.
//
// Configure via environment variables:
//   WEBHOOK_PROTOCOL  (default: http)
//   WEBHOOK_HOST      (default: localhost)
//   WEBHOOK_PORT      (default: 3000)
//   WEBHOOK_PATH      (default: /nightscout)
//
// Example:
//   WEBHOOK_PROTOCOL=https
//   WEBHOOK_HOST=192.168.10.5
//   WEBHOOK_PORT=33333
//   WEBHOOK_PATH=/nightscout
//
// Notes:
// - This is a server-side Nightscout plugin.
// - Uses sbx helper methods (lastSGVMgdl / lastSGVMills) for stability.
// - Deduplicates by timestamp so it triggers once per new SGV.
// - The SGV present at startup is skipped; only readings ingested after
//   the process starts will fire a webhook.
// - Only one request is in flight at a time. A failed request can be
//   retried on the next checkNotifications cycle if it is still the latest
//   reading. This is not a durable queue or an exactly-once protocol.
// ==================================================================

module.exports = function webhookPlugin(ctx) {
  // ------------------------------------------------------------------
  // Configuration, read by lib/server/env.js (env.webhook); a plugin
  // context without it gets the same reading.
  // ------------------------------------------------------------------
  const config = (ctx && ctx.webhook) || require('../server/env').readWebhookSettings();
  const WEBHOOK_PROTOCOL = config.WEBHOOK_PROTOCOL;
  const WEBHOOK_HOST = config.WEBHOOK_HOST;
  const WEBHOOK_PORT = config.WEBHOOK_PORT;
  const WEBHOOK_PATH = config.WEBHOOK_PATH;
  const WEBHOOK_URL = `${WEBHOOK_PROTOCOL}://${WEBHOOK_HOST}:${WEBHOOK_PORT}${WEBHOOK_PATH}`;

  const WEBHOOK_TIMEOUT_MS = 5000;

  const http = require('http');
  const https = require('https');
  const { urlToHttpOptions } = require('node:url');

  // mills of the last SGV for which a webhook was successfully delivered.
  let lastSentMills = null;
  // mills of the sole request currently in flight, or null.
  let pendingMills = null;
  // true after the first checkNotifications call; suppresses the startup SGV.
  let initialized = false;

  // ------------------------------------------------------------------
  // Send HTTP/HTTPS POST JSON webhook
  // Exposed on the returned object so tests can replace it.
  // ------------------------------------------------------------------
  function sendWebhook(payload, onSuccess, onFailure) {
    let parsed;
    try {
      parsed = urlToHttpOptions(new URL(WEBHOOK_URL));
    } catch {
      console.error('[Webhook] Invalid webhook URL');
      onFailure();
      return;
    }
    const protocol = parsed.protocol === 'https:' ? https : http;

    const body = JSON.stringify(payload);

    const options = {
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.path,
      method: 'POST',
      timeout: WEBHOOK_TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    };

    let completed = false;
    let deadline;

    function finish (success) {
      if (completed) return;
      completed = true;
      clearTimeout(deadline);
      if (success) onSuccess();
      else onFailure();
    }

    const req = protocol.request(options, function receive (res) {
      // Drain response to avoid socket issues in some Node versions.
      res.on('data', function drain () {});
      res.on('aborted', function aborted () { finish(false); });
      res.on('error', function responseError () { finish(false); });
      res.on('close', function closed () {
        // A close after end is harmless; a premature close is a failure.
        if (!res.complete) finish(false);
      });
      res.on('end', function ended () {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          finish(true);
        } else {
          console.warn('[Webhook] Non-2xx response from webhook endpoint:', res.statusCode);
          finish(false);
        }
      });
    });

    req.on('error', function requestError (err) {
      console.error('[Webhook] Webhook request failed:', err.message);
      finish(false);
    });

    function timedOut () {
      if (completed) return;
      console.error('[Webhook] Webhook request timed out after', WEBHOOK_TIMEOUT_MS, 'ms');
      finish(false);
      req.destroy();
    }

    req.on('timeout', timedOut);
    // Socket inactivity timeouts alone do not bound slow responses or DNS
    // resolution. A wall-clock deadline prevents a stuck single-flight lock.
    deadline = setTimeout(timedOut, WEBHOOK_TIMEOUT_MS);
    try {
      req.write(body);
      req.end();
    } catch (err) {
      finish(false);
      req.destroy();
      throw err;
    }
  }

  // ------------------------------------------------------------------
  // Nightscout lifecycle hook: called periodically
  // ------------------------------------------------------------------
  function checkNotifications(sbx) {
    if (!sbx) return;

    const mgdl = typeof sbx.lastSGVMgdl === 'function' ? sbx.lastSGVMgdl() : null;
    const mills = typeof sbx.lastSGVMills === 'function' ? sbx.lastSGVMills() : null;

    if (!mgdl || !mills) return;

    // On first call after startup, record the current SGV as already seen
    // so we do not fire a webhook for a reading that pre-dates this process.
    if (!initialized) {
      lastSentMills = mills;
      initialized = true;
      return;
    }

    // Never start a second request, even for a different timestamp. A late
    // success for an older reading could otherwise overwrite lastSentMills.
    // The next check will send the newest reading when the request settles.
    if (mills === lastSentMills || pendingMills !== null) return;

    const payload = {
      source: 'nightscout',
      mgdl,
      mills,
      iso: new Date(mills).toISOString()
    };

    pendingMills = mills;
    let settled = false;
    function settle (success) {
      // Callbacks belong to this attempt, not a later retry of the same mills.
      if (settled) return;
      settled = true;
      if (success) lastSentMills = mills;
      pendingMills = null;
    }

    try {
      // Use plugin.sendWebhook so tests can replace it.
      plugin.sendWebhook(payload, function onSuccess () { settle(true); }, function onFailure () { settle(false); });
    } catch (err) {
      settle(false);
      console.error('[Webhook] Webhook request failed:', err.message);
    }
  }

  // ------------------------------------------------------------------
  // Plugin metadata
  // ------------------------------------------------------------------
  const plugin = {
    name: 'webhook',
    label: 'Webhook Notifier',
    pluginType: 'notification',

    // Called once when the plugin initializes.
    init: function () {
      console.log('[Webhook] Enabled. Sending webhooks to:', WEBHOOK_URL);
    },

    // The address readings are sent to.
    url: WEBHOOK_URL,

    // Replaceable in tests.
    sendWebhook,

    // Called periodically by Nightscout.
    checkNotifications
  };

  return plugin;
};
