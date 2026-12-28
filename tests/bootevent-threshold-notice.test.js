'use strict';

/**
 * The notice at start for glucose alarm thresholds that cannot be right
 * (BF-314, BF-67, BF-86). It tells the operator; it never changes a threshold,
 * an alarm or what the site reports about its settings.
 */

require('should');

const express = require('express');
const request = require('supertest');
const bootevent = require('../lib/server/bootevent');
const levels = require('../lib/levels');
const { parse } = require('../lib/server/settings-from-env');
const simplealarms = require('../lib/plugins/simplealarms')({ levels });

const TITLE = 'Check your glucose alarm thresholds';
const units = require('../lib/units')();

// Start a site as far as the settings check. Without a database setting the
// start stops there, so nothing is contacted.
function start (source, change) {
  const { settings } = parse(source);
  if (change) change(settings);
  const before = JSON.stringify(settings.filteredSettings(settings));
  const env = { settings, err: [], notifies: [], enclave: { isApiKeySet: () => true } };
  const lines = [];
  const warn = console.warn;
  console.warn = line => lines.push(String(line));
  return new Promise(resolve => bootevent(env, { translate: text => text }, { profile: 'api' }).boot(resolve))
    .finally(() => { console.warn = warn; })
    .then(ctx => {
      JSON.stringify(settings.filteredSettings(settings)).should.equal(before);
      return {
        ctx, settings
        , notices: ctx.adminnotifies.getNotifies().filter(n => n.title === TITLE)
        , lines: lines.filter(line => line.startsWith(TITLE))
      };
    });
}

function alarmAt (settings, mgdl) {
  const mmol = settings.units.includes('mmol');
  const scale = value => mmol && value ? Number(units.mgdlToMMOL(value)) : value;
  const result = simplealarms.compareBGToTresholds(scale(mgdl), { settings, scaleMgdl: scale });
  return result.eventName ? result.eventName + ' ' + result.level : 'none';
}

describe('threshold notice at start', function () {

  // [environment, parts of the notice]
  const reported = [
    [{ BG_TARGET_BOTTOM: '3.9' }, ['BG_TARGET_BOTTOM is 3.9 mg/dL, outside 30 to 600 mg/dL. It is used as it is. The low alarm never sounds.'
      , 'BG_LOW (not set, so the default) is 55 mg/dL, which is not below BG_TARGET_BOTTOM. 2.9 mg/dL is used instead. The urgent low alarm never sounds.'
      , 'set DISPLAY_UNITS to mmol']]
    , [{ BG_TARGET_BOTTOM: '0' }, ['BG_TARGET_BOTTOM is 0 mg/dL', 'BG_LOW (not set']]
    , [{ BG_TARGET_BOTTOM: '-5' }, ['BG_TARGET_BOTTOM is -5 mg/dL', 'BG_LOW (not set']]
    , [{ BG_LOW: '3.9' }, ['BG_LOW is 3.9 mg/dL, outside 30 to 600 mg/dL. It is used as it is. The urgent low alarm never sounds.']]
    , [{ BG_LOW: '0' }, ['BG_LOW is 0 mg/dL', 'ALARM_URGENT_LOW']]
    , [{ BG_HIGH: '1000' }, ['BG_HIGH is 1000 mg/dL', 'The urgent high alarm never sounds.', 'ALARM_URGENT_HIGH']]
    , [{ BG_HIGH: '14' }, ['BG_HIGH is 14 mg/dL, outside 30 to 600 mg/dL. 181 mg/dL is used instead. The urgent high alarm is for readings above 181 mg/dL.']]
    , [{ BG_LOW: '90' }, ['BG_LOW is 90 mg/dL, which is not below BG_TARGET_BOTTOM. 79 mg/dL is used instead. The urgent low alarm is for readings below 79 mg/dL.']]
    , [{ BG_TARGET_TOP: '10' }, ['BG_TARGET_TOP is 10 mg/dL', 'The high alarm applies to every reading.', '9 mg/dL is used instead', '8 mg/dL is used instead']]
    , [{ BG_LOW: '55 mg/dl' }, ['BG_LOW is not a number. No value is used instead. The urgent low alarm never sounds.']]
    , [{ BG_TARGET_BOTTOM: 'x' }, ['BG_TARGET_BOTTOM is not a number', 'The low alarm never sounds.']]
    , [{ BG_TARGET_TOP: 'x', ALARM_TYPES: 'predict' }, ['Simple alarms are not enabled', 'Predictive alarms still sound, but can name the wrong direction or none.']]
    , [{ BG_HIGH: 'x' }, ['BG_HIGH is not a number', 'The urgent high alarm never sounds.']]
    , [{ BG_LOW: '0', ALARM_TYPES: 'simple predict' }, ['The urgent low alarm never sounds. Predictive alarms do not use it.']]
    , [{ BG_LOW: '0', ALARM_URGENT_LOW: 'off' }, ['The urgent low alarm is switched off by ALARM_URGENT_LOW.']]
    , [{ DISPLAY_UNITS: 'mmol', BG_LOW: '1.5' }, ['BG_LOW is 27 mg/dL (1.5 mmol/L)']]
  ];

  reported.forEach(function ([source, parts]) {
    it('reports ' + JSON.stringify(source), async function () {
      const site = await start(source);
      site.notices.length.should.equal(1);
      site.notices[0].persistent.should.equal(true);
      site.notices[0].count.should.equal(1);
      site.lines.should.eql([TITLE + ': ' + site.notices[0].message]);
      parts.forEach(part => site.notices[0].message.should.containEql(part));
    });
  });

  const quiet = [
    {}
    , { BG_LOW: '55', BG_TARGET_BOTTOM: '80', BG_TARGET_TOP: '180', BG_HIGH: '260' }
    , { BG_LOW: '30', BG_HIGH: '600' }
    , { BG_LOW: '' }
    , { DISPLAY_UNITS: 'mmol', BG_LOW: '3,0', BG_TARGET_BOTTOM: '3.9', BG_TARGET_TOP: '10', BG_HIGH: '14' }
    , { DISPLAY_UNITS: 'mmol', BG_TARGET_BOTTOM: '3.9', BG_HIGH: '260' }
    , { ALARM_LOW: 'off', ALARM_URGENT_LOW: 'off' }
  ];

  quiet.forEach(function (source) {
    it('is silent for ' + JSON.stringify(source), async function () {
      const site = await start(source);
      site.notices.should.eql([]);
      site.lines.should.eql([]);
    });
  });

  it('does not repeat a value that is not a number', async function () {
    const site = await start({ BG_LOW: 'pasted-by-mistake' });
    site.notices[0].message.should.not.containEql('pasted-by-mistake');
  });

  it('judges the thresholds IMPORT_CONFIG leaves in use', async function () {
    const bad = await start({}, settings => { settings.thresholds.bgLow = 3.9; });
    bad.notices[0].message.should.containEql('BG_LOW (from IMPORT_CONFIG) is 3.9 mg/dL');
    const corrected = await start({ BG_HIGH: '14' }, settings => { settings.thresholds.bgHigh = 250; });
    corrected.notices.should.eql([]);
  });

  it('leaves the alarms as they were, and says what they do', async function () {
    // 45, 70, 120, 200 and 300 mg/dL; 1 is a warning, 2 is urgent.
    const cases = [
      [{ BG_TARGET_BOTTOM: '3.9' }, ['none', 'none', 'none', 'high 1', 'high 2']]
      , [{ BG_LOW: '3.9' }, ['low 1', 'low 1', 'none', 'high 1', 'high 2']]
      , [{ BG_LOW: 'x' }, ['low 1', 'low 1', 'none', 'high 1', 'high 2']]
      , [{ BG_TARGET_BOTTOM: 'x' }, ['low 2', 'none', 'none', 'high 1', 'high 2']]
      , [{ BG_TARGET_TOP: 'x' }, ['low 2', 'low 1', 'none', 'none', 'high 2']]
      , [{ BG_HIGH: 'x' }, ['low 2', 'low 1', 'none', 'high 1', 'high 1']]
      , [{ BG_HIGH: '14' }, ['low 2', 'low 1', 'none', 'high 2', 'high 2']]
    ];
    for (const [source, expected] of cases) {
      const site = await start(source);
      [45, 70, 120, 200, 300].map(mgdl => alarmAt(site.settings, mgdl)).should.eql(expected);
    }
  });

  it('shows the text to admins only; a visitor gets the number of notices', async function () {
    const { ctx } = await start({ BG_LOW: '3.9', AUTH_DEFAULT_ROLES: 'denied' });
    async function readAs (admin) {
      ctx.authorization = {
        resolveWithRequest: (req, done) => done(null, { shiros: [] })
        , checkMultiple: () => admin
      };
      const app = express();
      app.use((req, res, next) => { res.sendJSONStatus = (r, status, message) => r.status(status).json({ message }); next(); });
      app.use(require('../lib/api/adminnotifiesapi')(ctx));
      return (await request(app).get('/adminnotifies').expect(200)).body.message;
    }
    const visitor = await readAs(false);
    visitor.should.eql({ notifies: [], notifyCount: 1 });
    const admin = await readAs(true);
    admin.notifies[0].title.should.equal(TITLE);
  });
});
