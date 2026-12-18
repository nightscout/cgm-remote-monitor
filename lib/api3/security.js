'use strict';

const apiConst = require('./const.json')
  , shiroTrie = require('shiro-trie')
  , opTools = require('./shared/operationTools')
  , clientIP = require('../server/client-ip')
  ;


function authenticate (opCtx) {
  const tenantAuthorization = require('./tenant-authentication').get(opCtx.req);
  if (tenantAuthorization) return Promise.resolve(tenantAuthorization);
  return new Promise(function promise (resolve, reject) {

    let { app, ctx, env, req, res } = opCtx;

    if (ctx.humanSessions) {
      let supplied;
      try { supplied = ctx.humanSessions.credential(req); } catch { return reject(opTools.sendJSONStatus(res, 401, apiConst.MSG.HTTP_401_BAD_TOKEN)); }
      if (supplied) {
        return ctx.authorization.resolveWithRequest(req, (error, result) => error
          ? reject(opTools.sendJSONStatus(res, error.code === 'HUMAN_SESSION_UNAVAILABLE' ? 503 : 401, apiConst.MSG.HTTP_401_BAD_TOKEN)) : resolve(result));
      }
    }

    if (!app.get('API3_SECURITY_ENABLE')) {
      const adminShiro = shiroTrie.new();
      adminShiro.add('*');
      return resolve({ shiros: [ adminShiro ] });
    }

    let token
    if (req.header('Authorization')) {
      const parts = req.header('Authorization').split(' ');
      if (parts.length === 2 && parts[0].toLowerCase() === 'bearer') {
        token = parts[1];
      }
    }

    if (!token) {
      return reject(
        opTools.sendJSONStatus(res, apiConst.HTTP.UNAUTHORIZED, apiConst.MSG.HTTP_401_MISSING_OR_BAD_TOKEN));
    }

    ctx.authorization.resolve({
      token, ip: clientIP.clientIPFor(env)(req), peer: req.socket?.remoteAddress
    }, function resolveFinish (err, result) {
      if (err) {
        if (result && result.throttled) {
          res.set('Retry-After', '60');
          return reject(opTools.sendJSONStatus(res, 429, 'Too many authentication attempts'));
        }
        return reject(
          opTools.sendJSONStatus(res, apiConst.HTTP.UNAUTHORIZED, apiConst.MSG.HTTP_401_BAD_TOKEN));
      }
      else {
        return resolve(result);
      }
    });
  });
}


/**
 * Checks for the permission from the authorization without error response sending
 * @param {any} auth
 * @param {any} permission
 */
function checkPermission (auth, permission) {
  if (auth) {
    const found = auth.shiros && Array.isArray(auth.shiros) ?
      auth.shiros.find(function checkEach (shiro) {
        return shiro && shiro.check(permission);
      }) : null;
    return typeof found === 'object' && found !== null;
  }
  else {
    return false;
  }
}



// READ and the 'r' in /status describe the same single-document operation.
// SEARCH, HISTORY and the storage socket always require admin for settings.
function readByIdPermission (app, col) {
  if (col.colName === 'settings' && app.get('API3_SETTINGS_STRICT_READ_ENABLED') !== false) {
    return 'api:settings:admin';
  }
  return `api:${col.colName}:read`;
}


function demandPermission (opCtx, permission) {
  return new Promise(function promise (resolve, reject) {
    const { auth, res } = opCtx;

    if (checkPermission(auth, permission)) {
      return resolve(true);
    } else {
      return reject(
        opTools.sendJSONStatus(res, apiConst.HTTP.FORBIDDEN, apiConst.MSG.HTTP_403_MISSING_PERMISSION.replace('{0}', permission)));
    }
  });
}


module.exports = {
  authenticate,
  checkPermission,
  readByIdPermission,
  demandPermission
};
