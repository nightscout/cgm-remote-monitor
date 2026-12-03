'use strict';

// entries-date-always-present (maintainer, 2026-11-28), the write-path half:
// every multitenant entry reaches storage with a finite numeric `date`, so its
// declared resend key (date, type) and every date read find it. The one place
// that decides an entry's date on the v1, socket and in-process create paths
// (lib/storage/write-intent.js). Single site never calls it.
//
// - a finite number is kept as sent (a fractional Loop date included);
// - strict dates (plan §2): a numeric string is the number it spells;
// - absent (or null): derived from sysTime, else dateString (each parsed by
//   Date.parse; v1 already wrote sysTime from dateString first);
// - none of the three: undatedEntryDate() below.
// Any other `date` (an object, a non-numeric string) is left as sent; the
// lean codec refuses it at storage (S0-doc §2.2, Q-S10b).

// A plain decimal: digits, at most one point, an optional leading minus.
const NUMERIC = /^-?[0-9]+(?:[.][0-9]+)?$/;

// Q-S10a (ratified by the maintainer 2026-11-28, row entries-date-always-present):
// an entry sent with no date, sysTime or dateString is dated at the server's
// receive time on every path, socket dbAdd included, as v1's planEntries sets
// sysTime to now for it.
function undatedEntryDate () {
  return Date.now();
}

function parsedTime (value) {
  if (typeof value !== 'string' || value === '') return NaN;
  return Date.parse(value);
}

// The entry's date as storage keys it, or the value as sent when it cannot
// be one (left to storage to refuse).
function entryDate (doc) {
  const date = doc.date;
  if (typeof date === 'number') return date;
  if (typeof date === 'string' && NUMERIC.test(date.trim())) {
    const n = Number(date.trim());
    if (Number.isFinite(n)) return n;
  }
  if (date !== undefined && date !== null) return date;
  for (const field of ['sysTime', 'dateString']) {
    const ms = parsedTime(doc[field]);
    if (Number.isFinite(ms)) return ms;
  }
  return undatedEntryDate();
}

// Sets doc.date in place (entryDate) and answers it.
function assignEntryDate (doc) {
  doc.date = entryDate(doc);
  return doc.date;
}

module.exports = { entryDate, assignEntryDate, undatedEntryDate };
