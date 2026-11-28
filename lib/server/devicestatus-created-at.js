'use strict';

// devicestatus-created-at-canonical (maintainer, 2026-11-28): every
// multitenant device-status write stores created_at in the canonical form v1
// prepares (lib/server/devicestatus.js: moment.parseZone(...).toISOString(),
// the sent offset kept in utcOffset; a text moment cannot read is the
// server's now). The socket dbAdd and API v3 create call this; v1 keeps its
// own lines, which this repeats.

var moment = require('moment');

function prepareCreatedAt (obj) {
  var d = moment(obj.created_at).isValid() ? moment.parseZone(obj.created_at) : moment();
  obj.created_at = d.toISOString();
  obj.utcOffset = obj.utcOffset ?? (d.utcOffset() || 0);
  return obj;
}

module.exports = { prepareCreatedAt };
