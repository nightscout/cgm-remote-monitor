'use strict';

// covers: lib/admin_plugins/cleanstatusdb.js, lib/admin_plugins/cleantreatmentsdb.js, lib/admin_plugins/cleanentriesdb.js, lib/admin_plugins/futureitems.js, translations/it_IT.json
// BF-318: a translated question or description of an Admin Tools deletion must
// not name another collection than the one the action deletes from.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const plugin = (name) => require('../lib/admin_plugins/' + name)({ }).actions;

// The texts of each deletion, by the collection it deletes from.
function textKeys () {
  const [futureTreatments, futureEntries] = plugin('futureitems');
  const actions = {
    devicestatus: plugin('cleanstatusdb')
    , treatments: plugin('cleantreatmentsdb').concat(futureTreatments)
    , entries: plugin('cleanentriesdb').concat(futureEntries)
  };
  return Object.entries(actions).flatMap(([collection, list]) => list.flatMap(action =>
    ['name', 'description', 'confirmText'].filter(field => action[field])
      .map(field => ({ collection, field, key: action[field], asks: Boolean(action.confirmText) }))));
}

// The words a translation file itself uses for another collection, for the
// languages where one has stood in a deletion text.
const OTHER_NAMES = {
  bg_BG: { treatments: /статус.устройство/, entries: /статус.устройство/ }
  , es_ES: { treatments: /entradas/ }
  , fr_FR: { treatments: /résultats/ }
  , he_IL: { treatments: /אוסף הרשומות/, devicestatus: /אוסף הרשומות/ }
  , nl_NL: { entries: /behandelingen/ }
  , zh_CN: { entries: /设备状态/ }
};

describe('Admin Tools deletion texts name their own collection', function () {
  const directory = path.join(__dirname, '../translations');
  const languages = fs.readdirSync(directory).filter(file => file.endsWith('.json')).map(file =>
    [file.slice(0, -5), JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'))]);
  const keys = textKeys();

  function wrong (check) {
    return languages.flatMap(([language, texts]) => keys
      .filter(entry => texts[entry.key] && check(language, texts, entry))
      .map(entry => language + ': ' + entry.key + ' => ' + texts[entry.key]));
  }

  it('covers every language and the three collections', function () {
    assert.ok(languages.length > 30, String(languages.length));
    assert.deepEqual([...new Set(keys.map(entry => entry.collection))].sort(), ['devicestatus', 'entries', 'treatments']);
  });

  it('writes no other collection\'s database name', function () {
    assert.deepEqual(wrong((language, texts, { collection, key }) => ['devicestatus', 'treatments', 'entries']
      .some(other => other !== collection && texts[key].toLowerCase().includes(other) && !key.toLowerCase().includes(other))), []);
  });

  // futureitems is left out: some languages say "events" for both of its actions.
  it('does not reuse another collection\'s question or description', function () {
    assert.deepEqual(wrong((language, texts, entry) => entry.asks && keys.some(other => other.asks
      && other.collection !== entry.collection && texts[other.key] === texts[entry.key])), []);
  });

  it('uses no word the language gives another collection', function () {
    assert.deepEqual(wrong((language, texts, { collection, key }) =>
      OTHER_NAMES[language]?.[collection]?.test(texts[key])), []);
  });
});
