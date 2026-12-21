'use strict';

require('should');

const { ObjectId } = require('mongodb');
const utils = require('../lib/api3/storage/mongoCollection/utils');
const shapes = require('./lib/regex-shapes');

describe('API3 mongoCollection selector helpers', function () {
  it('treats an object-shaped identifier as a literal value', function () {
    const identifier = { $ne: null };

    const filter = utils.filterForOne(identifier);

    filter.should.eql({
      $or: [
        { identifier: { $eq: identifier } }
      ]
    });
  });

  it('uses literal equality for filterForOne legacy ObjectId matching', function () {
    const identifier = '507f1f77bcf86cd799439011';

    const filter = utils.filterForOne(identifier);

    filter.$or[0].should.eql({ identifier: { $eq: identifier } });
    filter.$or[1]._id.should.have.property('$eq');
    filter.$or[1]._id.$eq.should.be.instanceof(ObjectId);
    filter.$or[1]._id.$eq.toString().should.equal(identifier);
  });

  it('uses literal equality for both identifier and legacy ObjectId matching', function () {
    const identifier = '507f1f77bcf86cd799439011';

    const filter = utils.identifyingFilter(identifier);

    filter.$or[0].should.eql({ identifier: { $eq: identifier } });
    // the records a read shows with this identifier: none of their own
    filter.$or[1].identifier.should.eql({
      $in: [null, '', 0, false, NaN],
      $not: { $type: ['array', 'decimal'] }
    });
    filter.$or[1]._id.should.have.property('$eq');
    filter.$or[1]._id.$eq.should.be.instanceof(ObjectId);
    filter.$or[1]._id.$eq.toString().should.equal(identifier);
  });

  it('treats operator-shaped fallback values as literal data', function () {
    const createdAt = { $ne: null };
    const eventType = { $regex: '.*' };

    const filter = utils.identifyingFilter(null, {
      created_at: createdAt,
      eventType
    }, ['created_at', 'eventType']);

    filter.should.eql({
      $or: [
        {
          $and: [
            { created_at: { $eq: createdAt } },
            { eventType: { $eq: eventType } },
            { identifier: { $exists: false } }
          ]
        }
      ]
    });
  });

  it('rejects unsafe regular expressions when QUERY_REGEX_REFUSE_UNSAFE=true', function () {
    process.env.QUERY_REGEX_REFUSE_UNSAFE = 'true';
    try {
      (() => utils.parseFilter([
        { field: 'notes', operator: 're', value: shapes.repeatedGroup('a') }
      ])).should.throw({ code: 'UNSAFE_REGEX' });
    } finally {
      delete process.env.QUERY_REGEX_REFUSE_UNSAFE;
    }
  });

  it('preserves safe regular expression filters', function () {
    utils.parseFilter([
      { field: 'notes', operator: 're', value: '^Correction' }
    ]).should.eql({ notes: { $regex: '^Correction' } });
  });
});
