'use strict';

// No stored record of any shape stops the loader, the profile or a plugin
// (lib/data/stored-record-guard.js). Each sink class has a case, and a sweep
// sets every field of representative records to each unexpected type and
// runs the loader's completeLoad and the server's plugin pass. Synthetic
// values only.

const should = require('should');
const fs = require('fs');
const { EventEmitter } = require('events');
const shapes = require('./fixtures/stored-record-shapes');
const recordGuard = require('../lib/data/stored-record-guard');
const { completeLoad } = require('../lib/data/dataloader');

const ENABLE = 'careportal boluscalc food bwp cage sage iage bage rawbg pump openaps loop iob cob basal ar2 upbat '
  + 'errorcodes simplealarms treatmentnotify xdripjs override dbsize runtimestate profile direction timeago bolus speech';

function serverEnv () {
  const saved = { ENABLE: process.env.ENABLE, DEVICESTATUS_ADVANCED: process.env.DEVICESTATUS_ADVANCED };
  process.env.ENABLE = ENABLE;
  process.env.DEVICESTATUS_ADVANCED = 'true';
  try {
    return require('../lib/server/env')();
  } finally {
    Object.keys(saved).forEach(function restore (key) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    });
  }
}

const env = serverEnv();
const language = require('../lib/language')(fs).set('en');

function makeCtx (notices) {
  const settings = env.settings;
  const ctx = { settings, language, moment: require('moment-timezone'), bus: new EventEmitter(), runtimeState: 'loaded' };
  ctx.levels = require('../lib/levels');
  ctx.levels.translate = language.translate;
  ctx.plugins = require('../lib/plugins')({ settings, language, levels: ctx.levels, moment: ctx.moment }).registerServerDefaults();
  ctx.ddata = require('../lib/data/ddata')();
  ctx.notifications = require('../lib/notifications')(env, ctx);
  ctx.adminnotifies = { addNotify: function (n) { if (notices) notices.push(n); } };
  return ctx;
}

function fill (ddata) {
  ddata.sgvs = shapes.sgvs();
  ddata.mbgs = [];
  ddata.cals = [];
  ddata.food = [];
  ddata.activity = [];
  ddata.dbstats = {};
  ddata.treatments = shapes.clone(shapes.TREATMENTS);
  ddata.devicestatus = shapes.clone(shapes.DEVICESTATUS);
  ddata.profiles = shapes.clone(shapes.PROFILES);
  ddata.lastUpdated = shapes.now;
  return ddata;
}

// Capture console output for the duration of fn.
function quietly (fn) {
  const lines = { warn: [], error: [], log: [] };
  const saved = { warn: console.warn, error: console.error, log: console.log, info: console.info };
  console.warn = function () { lines.warn.push([].slice.call(arguments)); };
  console.error = function () { lines.error.push([].slice.call(arguments)); };
  console.log = function () { lines.log.push([].slice.call(arguments)); };
  console.info = function () {};
  try {
    fn();
  } finally {
    Object.assign(console, saved);
  }
  return lines;
}

// The server's data-loaded pass (lib/server/bootevent.js), with plugin
// errors collected instead of logged.
function pluginPass (ctx) {
  const sbx = require('../lib/sandbox')().serverInit(env, ctx);
  ctx.plugins.setProperties(sbx);
  ctx.notifications.initRequests();
  ctx.plugins.checkNotifications(sbx);
  ctx.notifications.process(sbx);
  ctx.ddata.dataWithRecentStatuses();
  return sbx;
}

describe('stored records of an unexpected type', function () {
  this.timeout(30000);

  describe('the guard', function () {
    it('names a key that shadows an Object.prototype method with a non-function', function () {
      should(recordGuard.shadowedKey({ a: 1, toString: 'x' })).equal('toString');
      should(recordGuard.shadowedKey({ valueOf: 1 })).equal('valueOf');
      should(recordGuard.shadowedKey({ hasOwnProperty: true })).equal('hasOwnProperty');
      should(recordGuard.shadowedKey({ a: 1, constructor: 'x' })).be.null();
      should(recordGuard.shadowedKey({ a: { toString: 1 } })).be.null(); // one level; the loader walks
    });

    it('reads numbers without invoking anything on the value', function () {
      recordGuard.toNumber('5').should.equal(5);
      recordGuard.toNumber(5).should.equal(5);
      recordGuard.toNumber({ toString: 1 }).should.be.NaN();
      recordGuard.toNumber([1]).should.be.NaN();
      recordGuard.toNumber(null).should.be.NaN();
    });

    it('logs each record once, by collection and _id, never its contents', function () {
      const notices = [];
      const ctx = { adminnotifies: { addNotify: n => notices.push(n) } };
      const guard = recordGuard.forContext(ctx);
      recordGuard.forContext(ctx).should.equal(guard);
      const record = { _id: 'abc', notes: 'private words', nested: { toString: 1 } };
      const lines = quietly(function () {
        guard.isolate('treatments', [record, { _id: 'ok' }], function (r) { if (r.nested) throw new TypeError('x'); })
          .should.eql([{ _id: 'ok' }]);
        guard.isolate('treatments', [record], function () { throw new TypeError('again'); }).should.eql([]);
        guard.endLoad().should.equal(2);
        guard.endLoad().should.equal(0);
      });
      lines.warn.should.have.length(1);
      const text = lines.warn[0].join(' ');
      text.should.containEql('collection=treatments');
      text.should.containEql('_id=abc');
      text.should.not.containEql('private words');
      notices.should.have.length(1);
      notices[0].title.should.equal(recordGuard.NOTICE.title);
    });
  });

  describe('what the guard does not leave out', function () {
    it('a write into a frozen record is the caller\'s defect: thrown, never left out', function () {
      const guard = recordGuard.forContext({});
      const frozen = Object.freeze({ _id: 'shared', child: Object.freeze({ amount: 1 }) });
      (function () {
        guard.isolate('treatments', [frozen], function (r) { r.child.absolute = 1; });
      }).should.throw(TypeError, { message: /not extensible/ });
      guard.endLoad().should.equal(0);
    });
  });

  describe('each member of the class', function () {

    it('BF-191: processTreatments reads a treatment whose eventType is not text as no event', function () {
      const ddata = require('../lib/data/ddata')();
      const now = Date.now();
      ddata.treatments = [null, undefined, 5, true, { a: 1 }, ['Site Change'], 'Site Change', 'Temp Basal']
        .map(function (eventType, i) {
          return { _id: 't' + i, eventType: eventType, mills: now + i, created_at: new Date(now + i).toISOString(), duration: 30 };
        });
      ddata.processTreatments(true);
      ddata.sitechangeTreatments.length.should.equal(1);
      ddata.tempbasalTreatments.length.should.equal(1);
      ddata.sensorTreatments.length.should.equal(0);
      ddata.treatments.length.should.equal(8);
    });

    it('C4-2: a loop-disabled treatment whose duration fields are not numbers is read as finite, never a throw', function () {
      ['duration', 'durationInMilliseconds', 'originalDuration'].forEach(function (field) {
        [{ toString: 1, valueOf: 1 }, { a: 1 }, [1], 'x', true].forEach(function (value) {
          const ddata = require('../lib/data/ddata')();
          const now = Date.now();
          const disabled = { _id: 'a', eventType: 'OpenAPS Offline', mode: 'DISABLED_LOOP', mills: now - 60000, duration: 60, durationInMilliseconds: 3600000, originalDuration: 3600000 };
          disabled[field] = value;
          ddata.treatments = [disabled, { _id: 'b', eventType: 'OpenAPS Offline', mode: 'CLOSED_LOOP', mills: now, duration: 10 }];
          ddata.processTreatments(true);
          ddata.treatments.length.should.equal(2);
        });
      });
    });

    it('C4-2: AAPS open-ended and finite disables keep their numeric meaning', function () {
      const ddata = require('../lib/data/ddata')();
      const now = Date.now();
      // AAPS uploads an open-ended disable as about ten years, originalDuration 0.
      ddata.treatments = [
        { _id: 'a', eventType: 'OpenAPS Offline', mode: 'DISABLED_LOOP', mills: now - 600000, duration: 5256000, durationInMilliseconds: 315360000000, originalDuration: 0 }
        , { _id: 'b', eventType: 'OpenAPS Offline', mode: 'CLOSED_LOOP', mills: now, duration: 10 }
      ];
      const normalized = ddata.normalizeAapsRunningModes(ddata.treatments);
      normalized[0].durationInMilliseconds.should.equal(600000);
    });

    it('when processTreatments throws on records only together, the load keeps the treatments and derives nothing', function () {
      const ctx = makeCtx();
      const ddata = fill(ctx.ddata);
      const original = ddata.processTreatments;
      // A sink no guard covers yet: a record marked here throws.
      ddata.processTreatments = function (preserve) {
        if (ddata.treatments.some(t => t.unguarded)) throw new TypeError('unguarded sink');
        return original.call(ddata, preserve);
      };
      ddata.treatments[2].unguarded = true;
      const lines = quietly(function () { completeLoad(ddata, env, ctx); });
      // The probe runs each record alone on a fresh ddata, which does not
      // throw for the marked one; the second run then throws again and the
      // derived lists are emptied for this load.
      ddata.treatments.length.should.be.above(0);
      ddata.tempbasalTreatments.should.eql([]);
      lines.warn.length.should.be.above(0);
    });

    it('BF-191 second kind: profile schedule times, timezone and switch fields that are not text', function () {
      const helper = require('./inithelper')();
      const now = Date.now();
      const store = {
        dia: 3, timezone: 7, units: 'mg/dl'
        , basal: [{ time: '00:00', value: 1 }, { time: 7, value: 2 }]
        , carbratio: [{ time: '00:00', value: 10 }]
        , sens: [{ time: '00:00', value: 50 }]
        , target_low: [{ time: '00:00', value: 100 }]
        , target_high: [{ time: '00:00', value: 120 }]
      };
      const profile = require('../lib/profilefunctions')([{
        defaultProfile: 'Default', startDate: '2020-01-01T00:00:00.000Z', mills: 0, store: { Default: store }
      }], helper.ctx);
      profile.loadData([{ defaultProfile: 'Default', startDate: '2020-01-01T00:00:00.000Z', store: { Default: store } }]);

      should.not.exist(profile.getTimezone());
      profile.timeStringToSeconds(7).should.be.NaN();

      [{ profile: 7, profileJson: '{}' }, { profile: 'Lab', profileJson: '{bad' }, { profile: 'Lab', profileJson: { a: 1 } }]
        .forEach(function (fields) {
          profile.updateTreatments([Object.assign({ eventType: 'Profile Switch', mills: now - 60000, duration: 0 }, fields)], [], []);
          profile.getBasal(now).should.equal(1);
        });
    });

    it('a stored profile record that cannot be read is left out and the others load', function () {
      const helper = require('./inithelper')();
      const reported = [];
      const profile = require('../lib/profilefunctions')(null, helper.ctx, { onBadRecord: c => reported.push(c) });
      const good = shapes.clone(shapes.PROFILES[0]);
      const bad = shapes.clone(shapes.PROFILES[0]);
      bad._id = 'p2';
      bad.startDate = { toString: 1, valueOf: 1 };
      profile.loadData([bad, good]);
      profile.data.should.have.length(1);
      reported.should.eql(['profile']);
    });

    it('a combo bolus whose relative rate is not a number adds nothing to the basal', function () {
      const helper = require('./inithelper')();
      const now = Date.now();
      const profile = require('../lib/profilefunctions')(shapes.clone(shapes.PROFILES), helper.ctx);
      profile.updateTreatments([], [], [{ eventType: 'Combo Bolus', mills: now - 60000, duration: 60, relative: 'x' }]);
      profile.getTempBasal(now).totalbasal.should.equal(1);
    });
  });

  describe('a sweep over every field of representative records', function () {
    it('no shape of any field throws in the loader or the plugin pass, and no plugin reports an error', function () {
      const failures = [];
      let runs = 0;
      [['treatments', shapes.TREATMENTS], ['devicestatus', shapes.DEVICESTATUS], ['profiles', shapes.PROFILES]]
        .forEach(function ([kind, set]) {
          set.forEach(function (base) {
            shapes.leaves(base).forEach(function (path) {
              Object.entries(shapes.SHAPES).forEach(function ([name, shape]) {
                runs += 1;
                const ctx = makeCtx();
                const ddata = fill(ctx.ddata);
                shapes.setAt(ddata[kind].find(r => r._id === base._id), path, shapes.cloneShape(shape));
                const where = kind + '/' + base._id + '.' + path.join('.') + '=' + name;
                const lines = quietly(function () {
                  try {
                    completeLoad(ddata, env, ctx);
                    pluginPass(ctx);
                  } catch (err) {
                    failures.push(where + ' threw ' + err.name + ': ' + err.message);
                  }
                });
                lines.error.filter(l => /^Plugin error/.test(String(l[0]))).forEach(function (l) {
                  failures.push(where + ' ' + l[0] + ' ' + l[1] + ' ' + (l[2] && l[2].message));
                });
              });
            });
          });
        });
      runs.should.be.above(2000);
      failures.should.eql([]);
    });
  });
});
