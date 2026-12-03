'use strict';

// devicestatus-created-at-canonical (maintainer, 2026-11-28): every
// multitenant device-status write stores created_at in the canonical form v1
// prepares (lib/server/devicestatus.js: moment.parseZone(...).toISOString(),
// the sent offset kept in utcOffset; a text moment cannot read is the
// server's now). The socket dbAdd and API v3 create call this; v1 keeps its
// own lines, which this repeats.

var moment = require('moment');

// A created_at already canonical is left alone, with no utcOffset added
// (socket parity with single site for every corpus writer, which sends
// canonical text); any other text becomes canonical and keeps its offset in
// utcOffset unless the document states one.
function prepareCreatedAt (obj) {
  if (typeof obj.created_at === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$/.test(obj.created_at)
    && new Date(obj.created_at).toISOString() === obj.created_at) return obj;
  var d = moment(obj.created_at).isValid() ? moment.parseZone(obj.created_at) : moment();
  obj.created_at = d.toISOString();
  obj.utcOffset = obj.utcOffset ?? (d.utcOffset() || 0);
  return obj;
}

module.exports = { prepareCreatedAt };
