'use strict';
require('should');

describe('alarmStorage', function adapter () {
  var alarmStorage;

  beforeEach(function loadAdapter () {
    delete require.cache[require.resolve('../lib/storage/alarmStorage')];
    alarmStorage = require('../lib/storage/alarmStorage');
  });

  it('exports a factory function', function factory () {
    alarmStorage.should.be.a.Function();
  });

  it('factory returns an object with getSnoozes, setSnooze, ensureIndexes methods', function methods () {
    var storage = alarmStorage({});
    storage.getSnoozes.should.be.a.Function();
    storage.setSnooze.should.be.a.Function();
    storage.ensureIndexes.should.be.a.Function();
  });

  describe('ALARM_SNOOZE_SHARING setting', function sharing () {
    function readSetting (value) {
      var saved = process.env.ALARM_SNOOZE_SHARING;
      if (value === undefined) delete process.env.ALARM_SNOOZE_SHARING;
      else process.env.ALARM_SNOOZE_SHARING = value;
      try {
        return require('../lib/server/env')().alarm_snooze_sharing;
      } finally {
        if (saved === undefined) delete process.env.ALARM_SNOOZE_SHARING;
        else process.env.ALARM_SNOOZE_SHARING = saved;
      }
    }

    it('is off by default and for unrecognised values', function readFlags () {
      readSetting(undefined).should.equal(false);
      readSetting('maybe').should.equal(false);
      readSetting('on').should.equal(true);
    });

    it('is off for off and false in any case', function offFlags () {
      readSetting('off').should.equal(false);
      readSetting('FALSE').should.equal(false);
    });
  });

  describe('hasSharedNameHazard', function collectionNames () {
    var defaults = { entries_collection: 'entries', treatments_collection: 'treatments',
      profile_collection: 'profile', devicestatus_collection: 'devicestatus',
      alarmsnooze_collection: 'alarmsnooze' };

    it('is false when every collection has its default name', function defaultNames () {
      alarmStorage.hasSharedNameHazard(defaults).should.equal(false);
    });

    it('is true when a data collection is renamed but the snooze collection is not', function renamed () {
      alarmStorage.hasSharedNameHazard(Object.assign({}, defaults, { treatments_collection: 'site_b_treatments' }))
        .should.equal(true);
    });

    it('is false once the snooze collection has its own name', function isolated () {
      alarmStorage.hasSharedNameHazard(Object.assign({}, defaults,
        { treatments_collection: 'site_b_treatments', alarmsnooze_collection: 'site_b_alarmsnooze' }))
        .should.equal(false);
    });
  });

  it('rejects a collection that overlaps existing data', function collisions () {
    alarmStorage.hasSharedNameHazard({alarmsnooze_collection: 'treatments'}).should.equal(true);
    alarmStorage.hasSharedNameHazard({alarmsnooze_collection: 'auth_subjects'}).should.equal(true);
    alarmStorage.hasSharedNameHazard({alarmsnooze_collection: 'tenant', food_collection: 'tenant'}).should.equal(true);
  });
});
