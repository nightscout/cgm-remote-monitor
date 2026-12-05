'use strict';

const { refuse } = require('./artifact');

function selected (candidate, kind) {
  return ['entries', 'treatments', 'profile', 'devicestatus'].includes(kind) &&
    candidate.migrations.some(m => m.name === '0002_' + kind + '_resend_order' ||
      (['entries', 'treatments'].includes(kind) && m.name === '0001_' + kind + '_lean_clinical'));
}

// The selected schema carries a resend rank column. Lean entries are current
// but have none: no corpus client depends on which duplicate entry a resend
// updates, so they order by tagged identity.
function ranked (candidate, kind) {
  return selected(candidate, kind) && !(kind === 'entries' && candidate.migrations.some(m => m.name === '0001_entries_lean_clinical'));
}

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

module.exports = { selected, ranked, byRank };
