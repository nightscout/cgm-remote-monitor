'use strict';

const assert = require('assert').strict;
const coverage = require('../lib/basal-coverage');
const minute = 60000;
const alarm = (mills, deviceId, alarmType = 'occlusion') => ({
  mills, eventType: 'Note', tidepool: {deviceId, type: 'deviceEvent', subType: 'alarm', alarmType}
});
const rate = (mills, deviceId, absolute, duration = 5) => ({
  mills, eventType: 'Temp Basal', absolute, duration, tidepool: {deviceId, type: 'basal'}
});

describe('basal delivery coverage', function deliveryCoverage () {
  it('keeps the exact gap on delayed and duplicate alarms without mutating treatments', function delayedAlarm () {
    const next = 255 * minute;
    const rows = [rate(next, 'a', 1), alarm(0, 'a'), rate(-5 * minute, 'a', 1), alarm(0, 'a')];
    const original = JSON.stringify(rows);
    assert.deepEqual(coverage(rows).gaps, [{start: 0, end: next}]);
    assert.equal(JSON.stringify(rows), original);
    assert.deepEqual(coverage(rows.filter(r => r.absolute)).gaps, []);
  });

  it('never derives an interruption from silence, unrelated alarms, text or deleted records', function legacyHistory () {
    assert.deepEqual(coverage([{eventType: 'Note', mills: 0, notes: 'occlusion'},
      alarm(0, 'a', null), alarm(0, 'a', 'low_battery'), {...alarm(0), isValid: false},
      rate(0, 'a', 0)]).gaps, []);
  });

  it('requires the same source to restart, even for a missing device ID', function matchingStream () {
    const rows = [alarm(0), alarm(1, 'b'), rate(2, 'b', 1), rate(3, 'a', 1),
      rate(4, undefined, 1, 0), rate(5, undefined, -1), {...rate(6, undefined, 1), tidepool: undefined}];
    assert.deepEqual(coverage(rows).gaps, [{start: 0, end: Infinity}]);
    assert.deepEqual(coverage(rows.concat(rate(7, undefined, 1))).gaps, [{start: 0, end: 7}]);
  });

  it('covers only a bounded suspension and lets a later alarm interrupt it', function confirmedZero () {
    const zero = rate(0, 'a', 0, 45);
    const rows = [zero, alarm(0, 'a', 'no_insulin')];
    assert.deepEqual(coverage(rows).gaps, [{start: 45 * minute, end: Infinity}]);
    assert.deepEqual(coverage(rows.reverse().concat(alarm(minute, 'a'))).gaps, [{start: minute, end: Infinity}]);
    zero.tidepool = {deviceId: 'a', type: 'deviceEvent', subType: 'status', status: 'suspended'};
    assert.deepEqual(coverage(rows.concat(rate(45 * minute, 'a', 1))).gaps, []);
    assert.equal(coverage(rows.concat(rate(0, 'a', 1))).unknown(0), true);
  });

  it('keeps overlapping conflicting observations unknown until new evidence', function conflictingRates () {
    const rows = [alarm(0), rate(0, undefined, 0, 45), rate(minute, undefined, 1)];
    assert.deepEqual(coverage(rows).gaps, [{start: minute, end: Infinity}]);
    assert.deepEqual(coverage(rows.concat(rate(45 * minute, undefined, 1))).gaps, [{start: minute, end: 45 * minute}]);
    assert.deepEqual(coverage([alarm(0), rate(0, 'a', 1), rate(0, undefined, 1), rate(0, undefined, 2)]).gaps,
      [{start: 0, end: Infinity}]);
    const note = state => ({mills: 0, eventType: 'Note', basalDelivery: {version: 1, stream: 'a', state}});
    assert.ok(coverage([note('interrupted'), note('resumed')]).unknown(0));
  });

  it('splits a flat step for an interruption shorter than the sampling period', function splitStep () {
    const marker = (mills, state) => ({mills, eventType: 'Note', basalDelivery: {version: 1, stream: 'x', state}});
    const index = coverage([marker(5, 'interrupted'), marker(6, 'resumed')]);
    const points = [{d: 0, b: 1}, {d: 10, b: 1}];
    assert.deepEqual(index.mask(points), [points[0], {d: 5, b: 1}, {d: 5, b: null}, {d: 6, b: 1}, points[1]]);
    assert.deepEqual(coverage([alarm(-10), rate(8, undefined, 1)]).mask(points), [
      {d: -10, b: null}, {d: 8, b: 1}, points[1]]);
    assert.deepEqual(coverage([alarm(-10)]).mask(points), [{d: -10, b: null}]);
  });
});
