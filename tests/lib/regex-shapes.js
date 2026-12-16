'use strict';

// Pattern shapes for the regular-expression guard tests, assembled from parts
// so that each test names the shape it uses. MANY and ANY are the one-or-more
// and zero-or-more quantifiers.

const MANY = '+';
const ANY = '*';
const END = '$';

function group (body) {
  return '(' + body + ')';
}

// A group whose body repeats, itself repeated, anchored at the end: the
// shape the backtracking check refuses.
function repeatedGroup (term) {
  return group(term + MANY) + MANY + END;
}

// A group of two alternatives, repeated, anchored at the end: the other shape
// the backtracking check refuses.
function repeatedChoice (first, second) {
  return group(first + '|' + second) + MANY + END;
}

// `count` optional copies of `term` followed by `last`: a pattern the length
// limit and the backtracking check both let through.
function optionalRun (term, count, last) {
  return (term + ANY).repeat(count) + last;
}

// `count` copies of `ch` followed by `tail`: text for optionalRun to scan.
function textRun (ch, count, tail) {
  return ch.repeat(count) + tail;
}

// A pattern one character over `limit`.
function overLength (limit) {
  return 'a'.repeat(limit + 1);
}

module.exports = {
  MANY,
  ANY,
  group,
  repeatedGroup,
  repeatedChoice,
  optionalRun,
  textRun,
  overLength
};
