'use strict';

const times = require('../times');

// Only the opaque link used at sign-in can start a new session. A JWT in a
// shared link has the same expiry and rotation constraints as any other JWT.
module.exports = function createRenewal (client, link, request, update, signedIn) {
  const renewable = typeof link === 'string' && link && !link.includes('.');
  const auth = client.hashauth;
  let pending;
  let recoveredAt = -Infinity;
  let retryAt = 0;
  let delay = 30000;

  function current (session) {
    return client.authorized === session && !client.humanSession?.suppressesLegacy();
  }

  function refused (session) {
    if (!session?.token || !current(session)) return;
    // Stop sending the rejected bearer on HTTP and both sockets immediately.
    Object.assign(auth, {
      authenticated: false, tokenauthenticated: false, isAdmin: false,
      hasReadPermission: false, hasWritePermission: false, permissionlevel: 'NONE'
    });
    update(null);
    // A socket which refuses even the fresh session must not cause an
    // exchange/reconnect loop during a rolling update.
    if (renewable && link !== session.token && client.now - recoveredAt >= times.mins(5).msecs) {
      exchange(null, link);
    } else {
      auth.requestAuthentication(signedIn);
    }
  }

  function exchange (session, credential) {
    const recovery = session === null;
    pending = session;
    function finish (authorized, status) {
      // A sign-in, socket refusal or switch to OIDC can supersede this request.
      if (pending !== session) return;
      pending = undefined;
      if (!current(session)) return;
      if (recovery && auth.authenticated) return;
      if (authorized?.token && Array.isArray(authorized.permissionGroups) &&
          Number.isFinite(authorized.exp) && Number.isFinite(authorized.iat)) {
        retryAt = 0;
        delay = 30000;
        if (recovery) recoveredAt = client.now;
        auth.tokenauthenticated = true;
        update(authorized);
      } else if (recovery) {
        // A fresh exchange is a single attempt, even when the link was revoked.
        auth.requestAuthentication(signedIn);
      } else if (status === 401 || status === 403) {
        refused(session);
      } else {
        retryAt = client.now + delay;
        delay = Math.min(delay * 2, times.mins(5).msecs);
      }
    }
    request({
      url: '/api/v2/authorization/request/' + encodeURIComponent(credential),
      headers: recovery ? { 'X-NS-Session-Recovery': '1' } : {},
      timeout: 30000,
      dataType: 'json',
      success: authorized => finish(authorized),
      error: response => finish(null, response.status)
    });
  }

  function tick () {
    const session = client.authorized;
    if (!session?.token || pending === session || client.now < retryAt || !current(session)) return;
    const skew = Math.abs(session.iat * 1000 - session.lat);
    if (client.now > session.exp * 1000 - times.mins(15).msecs - skew) {
      exchange(session, session.token);
    }
  }

  return { tick, refused };
};
