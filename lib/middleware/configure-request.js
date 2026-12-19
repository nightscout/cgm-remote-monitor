'use strict';

const qs = require('qs');
const reservedNames = require('./reserved-names');

function parseQuery (value) {
  return reservedNames.dropReservedKeys(qs.parse(value, {
    allowPrototypes: true, arrayLimit: 1000, parameterLimit: 1000
  }));
}

// Express 5 reparses req.query on each access. Nightscout's API handlers build
// and refine filters across middleware, so retain one mutable query per request.
module.exports = function configureRequest(app) {
  app.set('query parser', parseQuery);
  app.use(function preserveRequest(req, res, next) {
    if (!Object.prototype.hasOwnProperty.call(req, 'query')) {
      Object.defineProperty(req, 'query', {
        value: req.query, writable: true, enumerable: true, configurable: true
      });
    }
    // Whichever parser sets the body, its reserved keys are dropped as the
    // query's are.
    if (!Object.prototype.hasOwnProperty.call(req, 'body')) {
      let body = req.body;
      Object.defineProperty(req, 'body', {
        get: function () { return body; },
        set: function (value) { body = reservedNames.dropReservedKeys(value); },
        enumerable: true, configurable: true
      });
    }
    // Express 4 parsers supplied an empty object for an unparsed body. Keep
    // that contract for legacy handlers; a matching parser still replaces it.
    if (req.body === undefined) req.body = {};
    if (reservedNames.hasReservedSegment(req.path)) {
      return res.status(400).json({ status: 400, message: 'Invalid path'
        , description: 'A path segment names no collection, record or field' });
    }
    next();
  });
};

// Before the legacy sub-app is mounted, Express can still expose flat keys
// such as "find[device]". Select the same acquisition the handler will use.
module.exports.legacyQuery = function legacyQuery (req) {
  if (Object.hasOwn(req, 'query')) return req.query;
  const start = req.url.indexOf('?');
  return parseQuery(start < 0 ? '' : req.url.slice(start + 1));
};
