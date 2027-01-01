'use strict';

// covers: tests/support/shape.js

require('should');

const shape = require('./support/shape');

const STEP = shape.STEP_MS;
const HOUR = 60 * 60 * 1000;
const YEAR = 365 * 24 * HOUR;

function newest (docs) { return Math.max.apply(null, docs.map(d => d.date)); }

describe('shapes: committed sites whose times follow the moment of load', function () {
  ['empty', 'recent-gap', 'days-of-history', 'looping-history'].forEach(function (name) {
    it(name + ': the documents match the counts it was rendered with', function () {
      const docs = shape.materialize(name);
      const counts = shape.counts(name);
      Object.keys(counts).forEach(k => docs[k].should.have.length(counts[k]));
    });
  });

  it('empty: no document in any collection', function () {
    const docs = shape.materialize('empty');
    Object.keys(docs).forEach(k => docs[k].should.have.length(0));
  });

  ['recent-gap', 'days-of-history', 'looping-history'].forEach(function (name) {
    it(name + ': rendered years ago, it loads with its newest reading at now', function () {
      // the stays-current control: the file's own times are old ...
      const raw = shape.read(name);
      (Date.now() - newest(raw.collections.entries)).should.be.above(YEAR);
      // ... and the load puts the newest reading in the last cycle
      const now = Date.now();
      const docs = shape.materialize(name, { now: now });
      const latest = newest(docs.entries);
      latest.should.be.belowOrEqual(now);
      (now - latest).should.be.below(STEP);
      (now - Date.parse(docs.entries[docs.entries.length - 1].dateString)).should.be.below(STEP);
      docs.devicestatus.forEach(d => (now - Date.parse(d.created_at)).should.be.below(5 * 24 * HOUR));
    });

    it(name + ': a load three years later is the same site, three years later', function () {
      const now = shape.read(name).anchorMs + 3 * YEAR;
      const docs = shape.materialize(name, { now: now });
      const later = shape.materialize(name, { now: now + 7 * 24 * HOUR });
      (newest(later.entries) - newest(docs.entries)).should.equal(7 * 24 * HOUR);
      docs.entries.map(d => d.sgv).should.eql(later.entries.map(d => d.sgv));
    });
  });

  it('keeps times that are not clinical times (a profile store startDate of 1970)', function () {
    const profile = shape.materialize('days-of-history').profile[0];
    profile.store[Object.keys(profile.store)[0]].startDate.should.equal('1970-01-01T00:00:00.000Z');
    (Date.now() - Date.parse(profile.startDate)).should.be.below(6 * 24 * HOUR);
  });

  it('looping-history: nested times move with the document they belong to', function () {
    const now = Date.now();
    const docs = shape.materialize('looping-history', { now: now });
    docs.devicestatus.forEach(function (d) {
      d.loop.timestamp.should.equal(d.created_at);
      d.loop.iob.timestamp.should.equal(d.created_at);
      d.pump.clock.should.equal(d.created_at);
    });
    const basals = docs.treatments.filter(t => t.eventType === 'Temp Basal');
    basals.length.should.be.above(1000);
    basals.forEach(t => t.timestamp.should.equal(t.created_at));
    (now - Date.parse(docs.treatments[docs.treatments.length - 1].created_at)).should.be.below(24 * HOUR);
  });

  it('recent-gap: a six-hour hole in every domain that ended an hour before the load', function () {
    const now = Date.now();
    const docs = shape.materialize('recent-gap', { now: now });
    const delta = shape.offsetFor(shape.read('recent-gap'), now);
    const anchor = shape.read('recent-gap').anchorMs;
    const from = anchor - 7 * HOUR + delta, to = anchor - HOUR + delta;
    docs.entries.filter(d => d.date >= from && d.date < to).should.have.length(0);
    docs.devicestatus.filter(d => Date.parse(d.created_at) >= from && Date.parse(d.created_at) < to).should.have.length(0);
    docs.entries.filter(d => d.date < from).length.should.be.above(500);
    docs.entries.filter(d => d.date >= to).length.should.equal(HOUR / STEP + 1);
    (now - newest(docs.entries)).should.be.below(STEP);
  });
});
