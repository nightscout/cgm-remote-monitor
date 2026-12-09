'use strict';

const { refuse } = require('./artifact');

// The clinical tables that carry a resend rank column. Entries have none: no
// corpus client depends on which duplicate entry a resend updates, so they
// order by tagged identity.
const RANKED = Object.freeze(['treatments', 'profile', 'devicestatus']);
const ranked = table => RANKED.includes(table);

// A tenant export carries ranks 1..N. The shared sequence stays with the
// installation. A restore asks it for fresh values in the captured order.
function byRank (rows, rankOf) {
  const ordered = new Array(rows.length);
  for (const row of rows) {
    const text = rankOf(row);
    const n = Number(text);
    if (!Number.isSafeInteger(n) || n < 1 || n > rows.length || String(n) !== text || ordered[n - 1]) {
      throw refuse('LIFECYCLE_LOGICAL_ORDER_UNAVAILABLE');
    }
    ordered[n - 1] = row;
  }
  return ordered;
}

module.exports = { RANKED, ranked, byRank };
