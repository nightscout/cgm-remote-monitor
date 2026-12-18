'use strict';

var express = require('express');
var pick = require('../utils/pick');

var consts = require('./../constants');
var clientIPFor = require('../server/client-ip').clientIPFor;
var {rateLimit, ipKeyGenerator} = require('express-rate-limit');

function init (env, authorization) {
  var endpoints = express( );
  var getRemoteIP = clientIPFor(env);

  var wares = require('./../middleware/index')(env);

  // A subject or role without a usable name is refused by storage; that is the
  // request's fault, not the database's.
  function sendWriteError (res, err) {
    if (err === authorization.storage.NAME_REQUIRED || authorization.storage.isIdError(err)) {
      res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST, 'Bad Request', err);
    } else {
      res.sendJSONStatus(res, consts.HTTP_INTERNAL_ERROR, 'Mongo Error', err);
    }
  }

  endpoints.use(wares.sendJSONStatus);
  // text body types get handled as raw buffer stream
  endpoints.use(wares.bodyParser.raw());
  // json body types get handled as parsed json
  endpoints.use(wares.bodyParser.json());
  // also support url-encoded content-type
  endpoints.use(wares.bodyParser.urlencoded({ extended: true }));

  function managementPermission (permission) {
    return authorization.isPermitted(permission, { purpose: 'management',
      sensitive: permission === 'admin:api:subjects:read' || /:(?:create|update|delete)$/.test(permission) });
  }

  // The transport peer cannot be chosen with a forwarding header. This
  // unconditional guard also protects the exchange before mixed failures
  // activate the database-backed limit shared by replicas.
  const exchangeLimit = rateLimit({
    windowMs: 60000, limit: 600, standardHeaders: 'draft-7', legacyHeaders: false
    , keyGenerator (req) {
      return ipKeyGenerator(req.socket?.remoteAddress || 'unknown');
    }
    , handler (req, res) {
      res.set('Retry-After', '60');
      res.sendJSONStatus(res, 429, 'Too many token requests', 'Retry after the interval in the Retry-After header.');
    }
  });

  endpoints.get('/request/:accessToken', exchangeLimit, async function requestAuthorize (req, res) {
    const accessToken = req.params.accessToken;
    const data = {ip: getRemoteIP(req), peer: req.socket?.remoteAddress};
    // A signed session can be renewed here; a bare access token is checked
    // through the same failed-sign-in path as every other credential.
    if (accessToken.includes('.')) data.token = accessToken;
    else data.api_secret = accessToken;
    const resolved = await authorization.resolve(data);
    if (resolved.throttled) {
      res.set('Retry-After', '60');
      return res.sendJSONStatus(res, 429, 'Too many authentication attempts', 'Retry after the interval in the Retry-After header.');
    }
    var authorized = resolved.subject && authorization.authorize(accessToken);

    if (authorized) {
      res.json(authorized);
    } else {
      res.sendJSONStatus(res, consts.HTTP_UNAUTHORIZED, 'Unauthorized', 'Invalid/Missing');
    }
  });

  endpoints.get('/permissions', managementPermission('admin:api:permissions:read'), function getSubjects (req, res) {
    res.json(authorization.seenPermissions);
  });

  endpoints.get('/permissions/trie', managementPermission('admin:api:permissions:read'), function getSubjects (req, res) {
    res.json(authorization.expandedPermissions());
  });
  endpoints.get('/subjects', managementPermission('admin:api:subjects:read'), function getSubjects (req, res) {
    res.json(authorization.storage.subjects.map(function eachSubject (subject) {
      // `notes` is stored and the admin UI has a column and an input for it, but
      // it was not served here, so the edit dialog populated that input from
      // undefined and the next save wrote an empty string back over whatever the
      // operator had written.
      return pick(subject, ['_id', 'name', 'accessToken', 'roles', 'notes']);
    }));
  });

  endpoints.post('/subjects', managementPermission('admin:api:subjects:create'), function createSubject (req, res) {
    authorization.storage.createSubject(req.body, function created (err, created) {
      if (err) {
        sendWriteError(res, err);
      } else {
        res.json(created);
      }
    });
  });

  endpoints.put('/subjects', managementPermission('admin:api:subjects:update'), function saveSubject (req, res) {
    authorization.storage.saveSubject(req.body, function saved (err, saved) {
      if (err) {
        sendWriteError(res, err);
      } else {
        res.json(saved);
      }
    });
  });

  endpoints.delete('/subjects/:_id', managementPermission('admin:api:subjects:delete'), function deleteSubject (req, res) {
    authorization.storage.removeSubject(req.params._id, function deleted (err) {
      if (err) {
        res.sendJSONStatus(res, consts.HTTP_INTERNAL_ERROR, 'Mongo Error', err);
      } else {
        res.json({ });
      }
    });
  });

  endpoints.get('/roles', managementPermission('admin:api:roles:list'), function getRoles (req, res) {
    res.json(authorization.storage.roles);
  });

  endpoints.post('/roles', managementPermission('admin:api:roles:create'), function createSubject (req, res) {
    authorization.storage.createRole(req.body, function created (err, created) {
      if (err) {
        sendWriteError(res, err);
      } else {
        res.json(created);
      }
    });
  });

  endpoints.put('/roles', managementPermission('admin:api:roles:update'), function saveRole (req, res) {
    authorization.storage.saveRole(req.body, function saved (err, saved) {
      if (err) {
        sendWriteError(res, err);
      } else {
        res.json(saved);
      }
    });
  });

  endpoints.delete('/roles/:_id', managementPermission('admin:api:roles:delete'), function deleteRole (req, res) {
    authorization.storage.removeRole(req.params._id, function deleted (err) {
      if (err) {
        res.sendJSONStatus(res, consts.HTTP_INTERNAL_ERROR, 'Mongo Error', err);
      } else {
        res.json({ });
      }
    });
  });

  endpoints.get('/debug/check/:permission', function check (req, res, next) {
    authorization.isPermitted(req.params.permission)(req, res, next);
  }, function debug (req, res) {
    res.json({check: true});
  });


  return endpoints;
}

module.exports = init;
