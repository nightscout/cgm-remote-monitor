'use strict';

const { isDatabaseError } = require('../storage/failures');

// Craft a JSON friendly status (or error) message.
function sendJSONStatus(res, status, title, description, warning) {
  var json = {
    status: status,
    message: title,
    // A PostgreSQL error (multitenant) is never serialized into the body: its
    // fields carry database text (detail, where, table, constraint). The
    // status and title stay; the error is logged by the caller.
    description: isDatabaseError(description) ? undefined : description
  };

  // Add optional warning message.
  if (warning) { json.warning = warning; }

  res.status(status).json(json);
}

function configure ( ) {
  function middleware (req, res, next) {
    res.sendJSONStatus = sendJSONStatus;
    next( );
  }
  return middleware;
}

module.exports = configure;
