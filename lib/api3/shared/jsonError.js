'use strict';

const { HTTP, MSG } = require('../const.json');

// Express identifies client errors while reading the request. Never pass
// through a parser message or log its error object: both may contain the body.
function jsonError (err, req, res, next) {
  if (res.headersSent) return next(err);
  switch (err.status) {
    case HTTP.BAD_REQUEST:
      return res.status(400).json({ status: 400, message: MSG.HTTP_400_BAD_REQUEST_BODY });
    case 413:
      return res.status(413).json({ status: 413, message: 'Payload Too Large' });
    case 415:
      return res.status(415).json({ status: 415, message: 'Unsupported Media Type' });
    default:
      console.error('API v3 failed to read a JSON request');
      return res.status(HTTP.INTERNAL_ERROR).json({
        status: HTTP.INTERNAL_ERROR, message: MSG.HTTP_500_INTERNAL_ERROR
      });
  }
}

module.exports = jsonError;
