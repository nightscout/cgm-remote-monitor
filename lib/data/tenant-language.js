'use strict';

// A language() built without translations differs between tenants only in
// lang and speechCode, so one instance per known language code serves every
// tenant of that language. Any other value gets its own instance, so the map
// is bounded by the language list. Callers read the instance, never set it.
const create = require('../language');
const known = new Map();

module.exports = function tenantLanguage (code) {
  const key = code || '';
  if (known.has(key)) return known.get(key);
  const language = create();
  language.set(code);
  if (!key || language.get(key)) known.set(key, language);
  return language;
};
