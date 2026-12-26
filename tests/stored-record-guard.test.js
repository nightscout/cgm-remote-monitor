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

// lib/server/env.js keeps one settings object for the process, and other
// test files change it (the enabled plugins among others). This file builds
// its own when its tests start, from a fresh copy of the module.
function freshServerEnv () {
  const id = require.resolve('../lib/server/env');
  const saved = require.cache[id];
  delete require.cache[id];
  try {
    return serverEnv();
  } finally {
    if (saved) require.cache[id] = saved; else delete require.cache[id];
  }
}

let env;
const language = require('../lib/language')(fs).set('en');

// notices, when given, collects the admin notices: the loader's (through
// adminnotifies) and the plugins' (through the bus, as on the server).
// ctx.requested collects every notification the pass requests.
function makeCtx (notices) {
  const settings = env.settings;
  const ctx = { settings, language, moment: require('moment-timezone'), bus: new EventEmitter(), runtimeState: 'loaded' };
  ctx.levels = require('../lib/levels');
  ctx.levels.translate = language.translate;
  ctx.plugins = require('../lib/plugins')({ settings, language, levels: ctx.levels, moment: ctx.moment, bus: ctx.bus }).registerServerDefaults();
  ctx.ddata = require('../lib/data/ddata')();
  ctx.notifications = require('../lib/notifications')(env, ctx);
  watchRequests(ctx);
  ctx.adminnotifies = { addNotify: function (n) { if (notices) notices.push(n); } };
  ctx.bus.on('admin-notify', ctx.adminnotifies.addNotify);
  return ctx;
}

function watchRequests (ctx) {
  const requestNotify = ctx.notifications.requestNotify;
  ctx.requested = [];
  ctx.notifications.requestNotify = function watched (notify) {
    ctx.requested.push(notify);
    return requestNotify.apply(this, arguments);
  };
}

// BF-297: a left-out record or a failed plugin is never a notification on
// the main display (an announcement in group "Data status" alternates with
// an All Clear, and each one is pushed).
function dataStatus (list) {
  return list.filter(n => n.isAnnouncement || n.group === 'Data status' || (n.plugin && n.plugin.name === 'datastatus'));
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

  before(function () {
    env = freshServerEnv();
  });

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

    // BF-296: the guard's own removal of a shadowing key is not such a write.
    // A frozen child (the level evaluator's shared documents) is replaced by
    // the record's own copy without the key; the record is kept, nothing is
    // thrown and the frozen child is unchanged.
    it('BF-296: a shadowing key in a frozen child is removed from the record\'s own copy, not thrown on', function () {
      const guard = recordGuard.forContext({});
      const child = Object.freeze({ toString: 1, amount: 1 });
      const record = { _id: 'shared-child', child };
      quietly(function () {
        guard.isolate('treatments', [record], function (r) { return recordGuard.ignoreShadowingKeys(r); })
          .should.eql([{ _id: 'shared-child', child: { amount: 1 } }]);
      });
      child.toString.should.equal(1);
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

  describe('per field: what a record with an unreadable field keeps', function () {
    const MEAL = shapes.TREATMENTS[0]._id;
    const AMOUNT_FIELDS = ['insulin', 'carbs', 'mills', 'created_at'];

    // IOB, COB and the bolus wizard preview after a load and a plugin pass,
    // with the meal bolus changed by mutate (or not at all).
    function totals (mutate) {
      const admin = [];
      const ctx = makeCtx(admin);
      const ddata = fill(ctx.ddata);
      if (mutate) mutate(ddata.treatments.find(t => t._id === MEAL));
      const emitted = [];
      ctx.bus.on('notification', n => emitted.push(n));
      let sbx;
      // Every run computes at the fixture's own instant, so totals compare exactly.
      const realNow = Date.now;
      Date.now = () => shapes.now;
      try {
        quietly(function () {
          completeLoad(ddata, env, ctx);
          sbx = pluginPass(ctx);
        });
      } finally {
        Date.now = realNow;
      }
      return {
        iob: sbx.properties.iob && sbx.properties.iob.iob
        , cob: sbx.properties.cob && sbx.properties.cob.cob
        , bwp: sbx.properties.bwp && sbx.properties.bwp.bolusEstimate
        , kept: ddata.treatments.some(t => t._id === MEAL)
        , leftOut: ddata.clinicalRecordsLeftOut
        , notices: admin
        , display: dataStatus(emitted).concat(dataStatus(ctx.requested))
        , clears: emitted.filter(n => n.clear)
      };
    }

    it('a bolus with any other field of any unexpected type still counts in IOB, COB and the bolus wizard preview', function () {
      const baseline = totals();
      baseline.iob.should.be.above(0);
      baseline.cob.should.be.above(0);
      baseline.kept.should.equal(true);
      baseline.leftOut.should.equal(0);
      baseline.notices.should.have.length(0);
      baseline.display.should.have.length(0);
      const fields = shapes.leaves(shapes.TREATMENTS[0]).filter(path => !AMOUNT_FIELDS.includes(path[0])).concat([['detail']]);
      const differences = [];
      fields.forEach(function (path) {
        Object.entries(shapes.SHAPES).forEach(function ([name, shape]) {
          const result = totals(t => shapes.setAt(t, path, shapes.cloneShape(shape)));
          ['iob', 'cob', 'bwp', 'kept', 'leftOut'].forEach(function (key) {
            if (result[key] !== baseline[key]) differences.push(path.join('.') + '=' + name + ' ' + key + ' ' + baseline[key] + ' -> ' + result[key]);
          });
          if (result.notices.length) differences.push(path.join('.') + '=' + name + ' raised an admin notice');
          if (result.display.length) differences.push(path.join('.') + '=' + name + ' raised a display notice');
        });
      });
      differences.should.eql([]);
    });

    it('a treatment whose insulin or carbs cannot be read is left out and one admin notice says so, nothing on the display', function () {
      const unreadable = Object.entries(shapes.SHAPES).filter(([, shape]) => shape !== null && shape !== '' && typeof shape !== 'number');
      unreadable.length.should.be.above(3);
      ['insulin', 'carbs'].forEach(function (field) {
        unreadable.forEach(function ([name, shape]) {
          const result = totals(t => { t[field] = shapes.cloneShape(shape); });
          result.kept.should.equal(false, field + '=' + name);
          result.leftOut.should.equal(1, field + '=' + name);
          result.notices.should.have.length(1, field + '=' + name);
          result.notices[0].title.should.equal(recordGuard.NOTICE.title);
          result.notices[0].message.should.containEql('insulin on board and carbs on board may be incomplete');
          result.display.should.have.length(0, field + '=' + name);
          result.clears.should.have.length(0, field + '=' + name);
        });
      });
    });

    it('a left-out insulin treatment raises an admin notice only: no notification, no Data status request, across loads', function () {
      const admin = [];
      const ctx = makeCtx(admin);
      const emitted = [];
      ctx.bus.on('notification', n => emitted.push(n));
      const realNow = Date.now;
      Date.now = () => shapes.now;
      try {
        quietly(function () {
          let ddata = fill(ctx.ddata);
          ddata.treatments.find(t => t._id === MEAL).insulin = 'x';
          completeLoad(ddata, env, ctx);
          pluginPass(ctx);
          ddata = fill(ctx.ddata);
          completeLoad(ddata, env, ctx);
          pluginPass(ctx);
        });
      } finally {
        Date.now = realNow;
      }
      emitted.should.eql([]);
      dataStatus(ctx.requested).should.eql([]);
      admin.should.have.length(1);
      admin[0].message.should.containEql(recordGuard.NOTICE.message);
      admin[0].message.should.containEql('insulin on board and carbs on board may be incomplete');
    });

    it('a nested object whose _id cannot be converted: the record is kept and the _id is read as text', function () {
      const ctx = makeCtx();
      const ddata = fill(ctx.ddata);
      ddata.treatments[0].detail = shapes.cloneShape(shapes.SHAPES.nested_id);
      ddata.devicestatus[0].detail = shapes.cloneShape(shapes.SHAPES.nested_id);
      const lines = quietly(function () { completeLoad(ddata, env, ctx); });
      const kept = ddata.treatments.find(t => t._id === MEAL);
      should.exist(kept);
      kept.detail._id.should.be.a.String();
      ddata.devicestatus.find(d => d._id === shapes.DEVICESTATUS[0]._id).detail._id.should.be.a.String();
      lines.warn.filter(l => /Stored record field ignored/.test(l.join(' '))).length.should.equal(2);
      lines.warn.filter(l => /left out/.test(l.join(' '))).should.have.length(0);
    });

    it('the treatment-to-curve fit: a treatment it throws on keeps its fields and is drawn without a glucose value', function () {
      const fit = require('../lib/data/treatmenttocurve');
      const ctx = makeCtx();
      const ddata = fill(ctx.ddata);
      const target = ddata.treatments[0];
      Object.defineProperty(target, 'glucose', { enumerable: true, configurable: true, get () { throw new TypeError('unreadable'); } });
      const guard = recordGuard.forContext(ctx);
      const lines = quietly(function () { fit(ddata, env, ctx, guard); });
      ddata.treatments.indexOf(target).should.be.above(-1);
      should.not.exist(target.mgdl);
      target.insulin.should.equal(1.5);
      lines.warn.filter(l => /field=glucose/.test(l.join(' '))).should.have.length(1);
      // Without a guard the throw reaches the caller, as before.
      (function () { fit(ddata, env, ctx, null); }).should.throw(TypeError);
    });
  });

  describe('the plugin pass, one plugin at a time', function () {
    const LOW = 45;

    function brokenCtx () {
      const ctx = makeCtx();
      const settings = Object.assign({}, env.settings, { enable: env.settings.enable.concat(['brokenprops', 'brokenchecks', 'brokenpill']) });
      quietly(function () {
        // Registered first, so every server plugin runs after them.
        ctx.plugins = require('../lib/plugins')({ settings, language, levels: ctx.levels, moment: ctx.moment, bus: ctx.bus });
        ctx.plugins.register([
          { name: 'brokenprops', label: 'Broken values', pluginType: 'pill-minor', setProperties () { throw new TypeError('in setProperties'); }
            , updateVisualisation () { throw new Error('not reached: its properties failed'); } }
          , { name: 'brokenchecks', label: 'Broken checks', pluginType: 'pill-minor', setProperties (sbx) { sbx.offerProperty('brokenchecks', () => ({ ok: true })); }
            , checkNotifications () { throw new TypeError('in checkNotifications'); } }
        ]);
        ctx.plugins.registerServerDefaults();
      });
      return ctx;
    }

    function lowPass (ctx, passes) {
      const emitted = [];
      const admin = [];
      ctx.bus.on('notification', n => emitted.push(n));
      ctx.bus.on('admin-notify', n => admin.push(n));
      let sbx;
      const lines = quietly(function () {
        for (let i = 0; i < passes; i++) {
          const ddata = fill(ctx.ddata);
          // Current readings, however long after loading this file the pass runs.
          const shift = Date.now() - shapes.now;
          ddata.sgvs.forEach(s => { s.mills += shift; });
          ddata.lastUpdated = Date.now();
          ddata.sgvs.slice(-3).forEach(s => { s.mgdl = LOW; });
          completeLoad(ddata, env, ctx);
          sbx = pluginPass(ctx);
        }
      });
      return { emitted, admin, sbx, lines };
    }

    it('a plugin that throws in setProperties or checkNotifications skips that plugin only; the low alarm still fires', function () {
      const { emitted, sbx, lines } = lowPass(brokenCtx(), 2);
      // Every other plugin's properties and alarms.
      should.exist(sbx.properties.iob);
      should.exist(sbx.properties.bgnow);
      should.exist(sbx.properties.brokenchecks);
      should.not.exist(sbx.properties.brokenprops);
      emitted.filter(n => n.level === require('../lib/levels').URGENT && !n.clear).length.should.be.above(0);
      sbx.pluginFailures.should.eql({ brokenprops: 'setProperties', brokenchecks: 'checkNotifications' });
      // One log line per plugin and phase, however many passes.
      const errors = lines.error.map(l => l.join(' ')).filter(l => /^Plugin error/.test(l));
      errors.should.have.length(2);
      errors.join('\n').should.not.containEql('in setProperties');
    });

    it('a failed plugin raises one admin notice per plugin and reason, and nothing on the display', function () {
      const ctx = brokenCtx();
      const { emitted, admin } = lowPass(ctx, 3);
      dataStatus(emitted).should.eql([]);
      dataStatus(ctx.requested).should.eql([]);
      emitted.filter(n => n.clear).should.eql([]);
      admin.should.have.length(2);
      const text = admin.map(n => n.title + ' ' + n.message).join('\n');
      text.should.containEql('Broken values');
      text.should.containEql('Broken checks');
      text.should.containEql('may be out of date');
      // The error's message can quote stored values; only its kind and location.
      text.should.not.containEql('in setProperties');
      text.should.not.containEql('in checkNotifications');
    });

    it('in the browser, a pill whose plugin failed says it is unavailable', function () {
      const ctx = brokenCtx();
      const pills = [];
      const sbx = { pluginBase: { updatePillText: (plugin, options) => pills.push([plugin.name, options]) }
        , showPlugins: 'brokenprops brokenchecks brokenpill', withExtendedSettings: () => sbx
        , pluginFailures: { brokenprops: 'setProperties' } };
      ctx.plugins.register([{ name: 'brokenpill', label: 'Broken pill', pluginType: 'pill-major', updateVisualisation () { throw new TypeError('x'); } }]);
      quietly(function () { ctx.plugins.updateVisualisations(sbx); });
      pills.filter(p => p[1].pillClass === 'warn' && /^broken/.test(p[0])).map(p => p[0]).sort().should.eql(['brokenpill', 'brokenprops']);
      pills.find(p => p[0] === 'brokenprops')[1].label.should.equal('Broken values');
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
                // Per field: only a treatment whose time, insulin or carbs
                // cannot be read may be left out, and then the display is told.
                if (kind !== 'profiles' && !ddata[kind].some(r => r && r._id === base._id)) {
                  const clinical = kind === 'treatments' && ['insulin', 'carbs', 'mills'].includes(path[0]);
                  if (!clinical) failures.push(where + ' left the record out');
                  else if (recordGuard.carriesAmount(base) && !(ddata.clinicalRecordsLeftOut > 0)) failures.push(where + ' left out an amount without telling');
                }
              });
            });
          });
        });
      runs.should.be.above(2000);
      failures.should.eql([]);
    });
  });
});
