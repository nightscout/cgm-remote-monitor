'use strict';

// Retry-After on a typed 503 (D6 H11, maintainer 2026-11-30): clients refused at
// the same moment (a rolling restart, a datastore loss) should not come back in
// the same second. The header carries a whole number of seconds from the base
// value to twice it, drawn uniformly; the spread is fixed, not a setting.
function retryAfter (seconds, random = Math.random) {
  if (!Number.isSafeInteger(seconds) || seconds < 1) throw new TypeError('Retry-After base must be a positive whole number of seconds');
  return String(seconds + Math.floor(random() * (seconds + 1)));
}

module.exports = { retryAfter };
