'use strict';

const shiroTrie = require('shiro-trie');

const consts = require('./../constants');
const sleep = require('util').promisify(setTimeout);
const { clientIPFor } = require('../server/client-ip');

// The JSON refusal lib/middleware/send-json-status.js installs, also on a
// router that does not install it (the notifications router).
function sendStatus (res, status, title, description) {
  if (typeof res.sendJSONStatus === 'function') return res.sendJSONStatus(res, status, title, description);
  res.status(status).json({ status, message: title, description });
}

// One observation of the shared delay per HTTP request. Socket messages use
// separate admissions and do not retain this state across messages.
const peerDeadline = Symbol('peer sign-in deadline');
const wrappedAccessToken = Symbol('bare access token wrapped for this request');

function requestPeerWait (req) {
  if (!req[peerDeadline]) req[peerDeadline] = {};
  return req[peerDeadline];
}

function init (env, ctx) {
  const getRemoteIP = clientIPFor(env);

  const ipdelaylist = require('./delaylist')(env, ctx);
  const addFailedRequest = ipdelaylist.addFailedRequest;
  const shouldDelayRequest = ipdelaylist.shouldDelayRequest;
  const requestSucceeded = ipdelaylist.requestSucceeded;

  var authorization = {};
  var storage = authorization.storage = require('./storage')(env, ctx);
  var defaultRoles = require('./defaultroles').parse(env.settings.authDefaultRoles);

  /**
   * Only a string is a secret or a token. The query and body parsers and
   * socket messages can also deliver numbers, objects and arrays; a present
   * value of any other type is a failed sign-in, never a lookup.
   */
  function presentsNonString (value) {
    return Boolean(value) && typeof value !== 'string';
  }

  /**
   * Loads JWT from request
   *
   * @param {*} req
   */
  function extractJWTfromRequest (req) {

    if (req.auth_token) return req.auth_token;

    let token;

    if (req.header('Authorization')) {
      const parts = req.header('Authorization').split(' ');
      if (parts.length === 2 && parts[0] === 'Bearer') {
        token = parts[1];
      }
    }

    if (!token) {
      let accessToken = req.query.token;
      if (!accessToken && req.body) {
        if (Array.isArray(req.body) && req.body.length > 0 && req.body[0].token) {
          accessToken = req.body[0].token;
          delete req.body[0].token;
        } else if (req.body.token) {
          accessToken = req.body.token;
          delete req.body.token;
        }
      }

      if (presentsNonString(accessToken)) {
        // Kept, so `resolve` refuses it as a failed sign-in rather than
        // reading the request as one with no credential.
        token = accessToken;
      } else if (accessToken) {
        // validate and parse the token
        const authed = authorization.authorize(accessToken);
        if (authed && authed.token) {
          token = authed.token;
          // This signed token was minted during this request. The caller
          // presented an access token, not an existing signed session.
          req[wrappedAccessToken] = true;
        }
      }
    }

    if (token) { req.auth_token = token; }

    return token;
  }

  authorization.extractToken = extractJWTfromRequest;

  /**
   * Fetches the API_SECRET from the request
   *
   * @param {*} req Express request object
   */
  function apiSecretFromRequest (req) {

    if (req.api_secret) return req.api_secret;

    let secret = req.query && req.query.secret ? req.query.secret : req.header('api-secret');

    if (!secret && req.body) {
      // try to get the secret from the body, but don't leave it there
      if (Array.isArray(req.body) && req.body.length > 0 && req.body[0].secret) {
        secret = req.body[0].secret;
        delete req.body[0].secret;
      } else if (req.body.secret) {
        secret = req.body.secret;
        delete req.body.secret;
      }
    }

    // store the secret hash on the request since the req may get processed again
    if (secret) { req.api_secret = secret; }
    return secret;
  }

  function authorizeAdminSecret (secret) {
    return env.enclave.isApiKey(secret);
  }

  authorization.seenPermissions = [];

  authorization.expandedPermissions = function expandedPermissions () {
    var permissions = shiroTrie.new();
    permissions.add(authorization.seenPermissions);
    return permissions;
  };

  authorization.resolveWithRequest = function resolveWithRequest (req, callback, humanPolicy = {}) {
    if (ctx.humanSessions) {
      let supplied;
      try { supplied = ctx.humanSessions.credential(req, { purpose: humanPolicy.purpose || 'data' }); } catch (error) { callback(error, {}); return; }
      // credential() refuses a human credential mixed with an API secret or
      // token, and returns null when the request carries none.
      if (supplied) {
        ctx.humanSessions.authenticate({ tenant: 'single', credential: supplied.token, request: req,
          purpose: humanPolicy.purpose || 'data', sensitive: humanPolicy.sensitive === true,
          stateChanging: humanPolicy.stateChanging === true })
          .then(({ actor }) => {
            const shiros = actor.permissionGroups.map(group => { const trie = shiroTrie.new(); trie.add(group); return trie; });
            callback(null, { shiros, subject: { _id: actor.subject } });
          }, error => callback(error, {}));
        return;
      }
    }
    const resolveData = {
      api_secret: apiSecretFromRequest(req)
      , token: extractJWTfromRequest(req)
      , ip: getRemoteIP(req)
      , peer: req.socket?.remoteAddress
      , peerWait: requestPeerWait(req)
      , wrappedAccessToken: req[wrappedAccessToken]
    };
    authorization.resolve(resolveData, callback);
  };

  /**
   * Check if the Apache Shiro-style permission object includes the permission.
   *
   * Returns a boolean true / false depending on if the permission is found.
   *
   * @param {*} permission Desired permission
   * @param {*} shiros Shiros
   */
  authorization.checkMultiple = function checkMultiple (permission, shiros) {
    var found = shiros && Array.isArray(shiros) ?
      shiros.find(function checkEach (shiro) {
        return shiro && shiro.check(permission);
      }) : null;
    return typeof found === 'object' && found !== null;
  };

  /**
   * The decision `resolve` makes for a presented secret or token, with none of
   * its failed-login delay or bookkeeping. Only a non-null result authorizes
   * the request. expiresAt is the JWT's exp in ms, null for a secret or a
   * bare access token. An expired JWT alone is a routine refresh (#8900).
   */
  function resolveCredential (data, defaultShiros) {

    // Check for API_SECRET first as that allows bailing out fast

    if (data.api_secret && authorizeAdminSecret(data.api_secret)) {
      var admin = shiroTrie.new();
      admin.add(['*']);
      return { result: { shiros: [admin] }, expiresAt: null };
    }

    // If we reach this point, we must be dealing with a role based token

    let token = null;
    let expiresAt = null;

    // Tokens have to be well formed JWTs
    try {
      const { payload: verified, reason } = env.enclave.verifyJWTWithReason(data.token);
      if (reason === 'expired' && !data.api_secret) {
        return { result: null, expiresAt: null, expired: true };
      }
      token = verified && verified.accessToken;
      if (token && Number.isSafeInteger(verified.exp)) expiresAt = verified.exp * 1000;
    } catch (err) {
      console.error('Error verifying JWT token:', err);
    }

    // Check if there's a token in the secret

    if (!token && data.api_secret) {
      if (storage.doesAccessTokenExist(data.api_secret)) {
        token = data.api_secret;
      }
    }

    // A JWT still verifies after its subject is deleted or the database is
    // dropped, so a token that names no subject fails like a wrong one.
    const result = token ? authorization.resolveAccessToken(token, null, defaultShiros) : null;
    return { result, expiresAt };
  }

  /**
   * The permissions a socket's credential carries now, for a credential that
   * was accepted once (at `authorize` or `subscribe`) and is checked again at
   * each later command and by the socket recheck (lib/server/socket-authority.js).
   * Same decision as `resolve` (or `resolveAccessToken` for a socket that
   * subscribed with `accessToken`), without the failed-login delay: the socket
   * presents the value it already presented, so it is not guessing, and a
   * revoked credential rechecked every interval must neither throttle the
   * address nor notify the admin. Returns `{ shiros, expiresAt }` (plus
   * `subject` / `defaults` as `resolve` gives them), or null when the
   * credential no longer resolves.
   *
   * @param {{ api_secret?: string, token?: string, accessToken?: string }} data
   */
  authorization.recheck = function recheck (data) {
    data = data || {};
    const defaultShiros = storage.rolesToShiros(defaultRoles);

    if (data.accessToken) {
      const result = authorization.resolveAccessToken(data.accessToken, null, defaultShiros);
      return result ? Object.assign({}, result, { expiresAt: null }) : null;
    }

    const api_secret = data.api_secret && data.api_secret !== 'null' ? data.api_secret : null;
    if (!api_secret && !data.token) {
      return { shiros: defaultShiros, defaults: true, expiresAt: null };
    }

    const resolved = resolveCredential({ api_secret: api_secret, token: data.token }, defaultShiros);
    return resolved.result ? Object.assign({}, resolved.result, { expiresAt: resolved.expiresAt }) : null;
  };

  /**
   * Resolve an API secret or token and return the permissions associated with
   * the secret / token
   *
   * @param {*} data
   * @param {*} callback
   */
  authorization.resolve = async function resolve (data, callback) {

    if (!data.ip) {
      console.error('Trying to authorize without IP information');
      const result = { shiros: [] };
      if (callback) { callback(null, result); }
      return result;
    }

    data.api_secret = data.api_secret || null;

    if (data.api_secret === 'null') { // TODO find what's sending this anomaly
      data.api_secret = null;
    }

    const delayKeys = ipdelaylist.keysFor(data);

    // Always honour the ordinary delay before checking any credential. Take
    // both deadlines at admission so overlapping waits never add together.
    const requestDelay = shouldDelayRequest(delayKeys);
    const peer = ipdelaylist.peerAttempt(data, delayKeys);
    // Only a previously signed session avoids the proxy-wide quota. A bare
    // access token wrapped during this request still consumes an attempt.
    const signedSession = peer && !data.api_secret && !data.wrappedAccessToken
      && typeof data.token === 'string' && Boolean(env.enclave.verifyJWT(data.token)?.accessToken);
    const sharedPeer = peer && (data.peerWait?.sharedPeer ||
      await ipdelaylist.sharedPeerAttempt({...data, signedSession}));
    if (sharedPeer && data.peerWait) data.peerWait.sharedPeer = sharedPeer;
    if (sharedPeer) peer.waitUntil = Math.max(peer.waitUntil, sharedPeer.waitUntil);
    if (peer && data.peerWait) {
      // Some routes check more than one permission. A renewed peer window
      // must not make one HTTP request pay the extra wait twice.
      if (data.peerWait.until === undefined) data.peerWait.until = peer.waitUntil;
      peer.waitUntil = data.peerWait.until;
    }
    if (sharedPeer?.limited) {
      const limited = {shiros: [], throttled: true};
      if (callback) callback('Too many authentication attempts', limited);
      return limited;
    }
    if (requestDelay) await sleep(requestDelay);

    // A signed session alone can skip the extra shared wait. It must still
    // pass the normal expiry, subject and permission checks below. Never
    // exempt an API secret, even when supplied alongside a signed session.
    if (peer && peer.waitUntil > Date.now()) {
      const remaining = peer.waitUntil - Date.now();
      if (!signedSession && remaining > 0) await sleep(remaining);
    }

    const authAttempted = (data.api_secret || data.token) ? true : false;
    const defaultShiros = storage.rolesToShiros(defaultRoles);

    // If there is no token or secret, return default permissions
    if (!authAttempted) {
      const result = { shiros: defaultShiros, defaults: true };
      if (callback) { callback(null, result); }
      return result;
    }

    const resolved = resolveCredential(data, defaultShiros);

    if (resolved.result) {
      requestSucceeded(delayKeys);
      if (callback) { callback(null, resolved.result); }
      return resolved.result;
    }

    // Keep the refusal and any existing delay. Expiry alone neither adds a
    // failure nor clears a previous one, and should not warn the operator.
    if (!resolved.expired) {
      console.error('Resolving secret/token to permissions failed');
      addFailedRequest(delayKeys);
      // Retries already held by their own counters should not keep other
      // clients behind a proxy waiting.
      if (peer && !requestDelay) {
        ipdelaylist.recordPeerFailure(peer);
        if (sharedPeer) await ipdelaylist.recordSharedPeerFailure(sharedPeer);
      }

      ctx.bus.emit('admin-notify', {
        title: ctx.language.translate('Failed authentication')
        , message: ctx.language.translate('A device at IP address %1 attempted authenticating with Nightscout with wrong credentials. Check if you have an uploader setup with wrong API_SECRET or token?', data.ip)
      });
    }

    if (callback) { callback('All validation failed', {}); }
    return {};

  };

  /**
   * The permissions of a caller that presents no credential: the deployment's
   * AUTH_DEFAULT_ROLES, exactly what `resolve` answers when neither a secret
   * nor a token is supplied.
   *
   * Unlike `resolve`, this does not wait on the failed-authentication delay.
   * That delay slows guessing, and a caller with no credential is not
   * guessing: the answer is the same fixed set of default permissions whatever
   * the delay state of its address, so waiting would protect nothing. It
   * neither records a failure nor clears one. Only for callers that have been
   * established to carry no credential at all; anything carrying a value, good
   * or bad, must go through `resolve`.
   */
  authorization.resolveAnonymous = function resolveAnonymous (callback) {
    const result = { shiros: storage.rolesToShiros(defaultRoles), defaults: true };
    if (callback) { callback(null, result); }
    return result;
  };

  authorization.resolveAccessToken = function resolveAccessToken (accessToken, callback, defaultShiros) {

    if (typeof accessToken !== 'string') {
      if (callback) { callback('Subject not found', null); }
      return null;
    }

    if (!defaultShiros) {
      defaultShiros = storage.rolesToShiros(defaultRoles);
    }

    let resolved = storage.resolveSubjectAndPermissions(accessToken);
    if (!resolved || !resolved.subject) {
      if (callback) { callback('Subject not found', null); }
      return null;
    }

    let shiros = resolved.shiros.concat(defaultShiros);
    const result = { shiros, subject: resolved.subject };
    if (callback) { callback(null, result); }
    return result;
  };

  /**
   * Check if the client has a permission execute an action,
   * based on an API KEY or JWT in the request.
   *
   * Used to authorize API calls
   *
   * @param {*} permission Permission being checked
   */
  authorization.isPermitted = function isPermitted (permission, humanPolicy = {}) {
    authorization.seenPermissions = [...new Set([...authorization.seenPermissions, permission])].sort();

    async function check (req, res, next) {

      if (ctx.humanSessions) {
        try {
          const supplied = ctx.humanSessions.credential(req, { purpose: humanPolicy.purpose || 'data' });
          if (supplied) {
            const current = await new Promise((resolve, reject) => authorization.resolveWithRequest(req,
              (error, value) => error ? reject(error) : resolve(value), humanPolicy));
            if (authorization.checkMultiple(permission, current.shiros)) {
              if (humanPolicy.purpose === 'management') {
                // Existing handlers finish with JSON only after their operation
                // succeeds. Touch under the session fence before sending that
                // success; failed authorization/validation never extends idle.
                const json = res.json;
                res.json = function completeHumanManagement (body) {
                  res.json = json;
                  if (res.statusCode >= 400) return json.call(res, body);
                  ctx.humanSessions.authenticate({ tenant: 'single', credential: supplied.token, request: req,
                    purpose: 'management', activity: true }).then(() => json.call(res, body), error => {
                    res.status(error.code === 'HUMAN_SESSION_UNAVAILABLE' ? 503 : 401);
                    json.call(res, { error: error.code === 'HUMAN_SESSION_UNAVAILABLE' ? 'HUMAN_SESSION_UNAVAILABLE' : 'HUMAN_SESSION_REFUSED' });
                  });
                  return res;
                };
              }
              return next();
            }
            return sendStatus(res, consts.HTTP_UNAUTHORIZED, 'Unauthorized', 'Invalid/Missing');
          }
        } catch (error) {
          // A refused transport (foreign origin, missing same-origin evidence,
          // CSRF) answers 403; an unavailable store 503; anything else 401.
          const status = error.code === 'HUMAN_SESSION_UNAVAILABLE' ? 503 : error.status === 403 ? 403 : consts.HTTP_UNAUTHORIZED;
          return sendStatus(res, status, status === 503 ? 'Service Unavailable' : status === 403 ? 'Forbidden' : 'Unauthorized', 'Invalid/Missing');
        }
      }

      var remoteIP = getRemoteIP(req);
      var secret = apiSecretFromRequest(req);
      var token = extractJWTfromRequest(req);

      const data = {
        api_secret: secret, token, ip: remoteIP, peer: req.socket?.remoteAddress
        , peerWait: requestPeerWait(req)
        , wrappedAccessToken: req[wrappedAccessToken]
      };

      const permissions = await authorization.resolve(data);
      if (permissions.throttled) {
        res.set('Retry-After', '60');
        res.sendJSONStatus(res, 429, 'Too many authentication attempts', 'Retry after the interval in the Retry-After header.');
        return;
      }
      const permitted = authorization.checkMultiple(permission, permissions.shiros);

      if (permitted) {
        next();
        return;
      }

      res.sendJSONStatus(res, consts.HTTP_UNAUTHORIZED, 'Unauthorized', 'Invalid/Missing');
    }

    return check;

  };

  /**
   * Generates a JWT based on an access token / authorizes an existing token
   *
   * @param {*} accessToken token to be used for generating a JWT for the client
   */
  authorization.authorize = function authorize (accessToken) {

    if (typeof accessToken !== 'string') return null;

    let userToken = accessToken;
    const decodedToken = env.enclave.verifyJWT(accessToken);

    if (decodedToken && decodedToken.accessToken) {
      userToken = decodedToken.accessToken;
    }

    var subject = storage.findSubject(userToken);
    var authorized = null;

    if (subject) {
      const token = env.enclave.signJWT({ accessToken: subject.accessToken });
      const decoded = env.enclave.verifyJWT(token);

      var roles = subject.roles ? [...new Set(subject.roles.concat(defaultRoles))] : defaultRoles;
    authorized = {
        token
        , sub: subject.name
        , permissionGroups: roles.map(storage.roleToPermissions)
        , iat: decoded.iat
        , exp: decoded.exp
      };
    }

    return authorized;
  };

  authorization.endpoints = require('./endpoints')(env, authorization);

  return authorization;
}

module.exports = init;
