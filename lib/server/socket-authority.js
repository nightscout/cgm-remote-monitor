'use strict';

/*
 * What a socket was admitted with stays true only while its credential does.
 * Socket.IO keeps a connection open indefinitely, so a decision taken once at
 * `authorize` or `subscribe` would otherwise outlive a deleted subject, a
 * stripped role or an expired JWT until the server restarts.
 *
 * Commands re-resolve the credential at each event (ctx.authorization.recheck).
 * This module covers what the server sends unasked: every socket that joined a
 * delivery room is tracked with the credential it joined with and the
 * permission the room needs, and it is closed
 *   - at its JWT's exp, so no frame goes out on an expired credential, and
 *   - at the next recheck when the credential no longer resolves (revoked) or
 *     no longer carries the room's permission (lost read).
 * Closing ends the socket's transport, not its namespace: the stock clients
 * reconnect, authorize or subscribe again with the credential they hold now
 * (the web client renews its JWT before exp and sends it on reconnect), and
 * are sent the full data again; a credential that no longer resolves is
 * refused there as at any first authorize. This is multitenant realtime's
 * behaviour (tenancy contract C2(11), core c2a2e0dbc: cause
 * REALTIME_CREDENTIAL_EXPIRED closes the transport; recheck interval
 * DEFAULT_RECHECK_MS 30 s), applied to the single-site socket server.
 */

// The revocation bound: multitenant realtime's DEFAULT_RECHECK_MS.
const RECHECK_MS = 30000;
// setTimeout's largest delay; a later exp is re-armed when the timer fires.
const MAX_TIMER_MS = 2147483647;

function init (ctx, { recheckMs = RECHECK_MS, now = Date.now } = {}) {
  const tracked = new Map();

  // The credential's current permissions, or null when it no longer resolves.
  function current (credential) {
    return ctx.authorization.recheck(credential || {});
  }

  function untrack (socket) {
    const entry = tracked.get(socket);
    if (!entry) return;
    clearTimeout(entry.timer);
    tracked.delete(socket);
  }

  function close (socket) {
    untrack(socket);
    // Discard what is still buffered: nothing more reaches this credential.
    socket.conn.close(true);
  }

  function arm (socket, entry, expiresAt) {
    clearTimeout(entry.timer);
    entry.timer = null;
    if (expiresAt === null || expiresAt === undefined) return;
    entry.timer = setTimeout(function expired () { check(socket); }
      , Math.min(Math.max(0, expiresAt - now()), MAX_TIMER_MS));
    if (entry.timer.unref) entry.timer.unref();
  }

  /**
   * Re-resolve one tracked socket; close its transport when the credential no
   * longer resolves, is past exp, or lacks the permission its room needs.
   * @returns {Boolean} whether the socket stays open
   */
  function check (socket) {
    const entry = tracked.get(socket);
    if (!entry) return true;
    const authority = current(entry.credential);
    if (!authority
      || (authority.expiresAt !== null && now() >= authority.expiresAt)
      || !entry.holds(authority.shiros, socket)) {
      close(socket);
      return false;
    }
    arm(socket, entry, authority.expiresAt);
    return true;
  }

  /**
   * Track a socket that joined a delivery room. Tracking it again (a new
   * `authorize` or `subscribe`) replaces the credential and the permission.
   *
   * @param {Object} socket server-side Socket.IO socket
   * @param {Object} credential what it authorized with ({ api_secret, token } or { accessToken })
   * @param {Function} holds (shiros, socket) => whether it may still receive
   */
  function track (socket, credential, holds) {
    let entry = tracked.get(socket);
    if (!entry) {
      entry = { timer: null };
      tracked.set(socket, entry);
      socket.once('disconnect', function forget () { untrack(socket); });
    }
    entry.credential = credential;
    entry.holds = holds;
    return check(socket);
  }

  function sweep () {
    for (const socket of [...tracked.keys()]) check(socket);
  }

  const interval = setInterval(sweep, recheckMs);
  if (interval.unref) interval.unref();
  ctx.bus.on('teardown', function stopRecheck () {
    clearInterval(interval);
    for (const socket of [...tracked.keys()]) untrack(socket);
  });

  return { current, track, untrack, check, sweep, size: () => tracked.size };
}

module.exports = init;
module.exports.RECHECK_MS = RECHECK_MS;
