'use strict';

require('should');

var moment = require('moment');

describe('query', function ( ) {
  var query = require('../lib/server/query');
  var safeRegex = require('../lib/server/safe-regex');
  var shapes = require('./lib/regex-shapes');

  it('should provide default options', function ( ) {
    var opts = query();

    var low = moment().utc().subtract(4, 'days').subtract(1, 'minutes').format();
    var high = moment().utc().subtract(4, 'days').add(1, 'minutes').format();

    opts.date['$gte'].should.be.greaterThan(low);
    opts.date['$gte'].should.be.lessThan(high);
  });

  it('should not override non default options', function ( ) {
    var opts = query({}, {
      deltaAgo: 2 * 24 * 60 * 60000,
      dateField: 'created_at'
    });

    var low = moment().utc().subtract(2, 'days').subtract(1, 'minutes').format();
    var high = moment().utc().subtract(2, 'days').add(1, 'minutes').format();

    opts.created_at['$gte'].should.greaterThan(low);
    opts.created_at['$gte'].should.lessThan(high);
  });

  it('should not enforce date filter if query includes id', function ( ) {
    var opts = query({ find: { _id: 1234 } });

    (typeof opts.date).should.equal('undefined')
  });

  it('should keep non-ObjectId _id queries as strings', function ( ) {
    var uuid = '69F15FD2-8075-4DEB-AEA3-4352F455840D';
    var opts = query({ find: { _id: uuid } });

    opts._id.should.equal(uuid);
  });

  it('should name each 24-hex id in an _id list in both forms', function ( ) {
    var hex = '5f2600000000000000000d01';
    var opts = query({ find: { _id: { $in: [hex, 'not-hex'] }, created_at: { $gte: '2020-01-01' } } });
    opts._id.$in.map(String).should.eql([hex, hex, 'not-hex']);
    opts._id.$in[0].constructor.name.should.equal('ObjectId');
    (typeof opts._id.$in[1]).should.equal('string');
    var nin = query({ find: { _id: { $nin: [hex] }, created_at: { $gte: '2020-01-01' } } });
    nin._id.$nin.map(String).should.eql([hex, hex]);
  });

  it('should convert ObjectId-shaped _id queries', function ( ) {
    var objectId = '55cbd4e47e726599048a3f91';
    var opts = query({ find: { _id: objectId } });

    opts._id.toString().should.equal(objectId);
  });
  describe('date filter normalization', function () {
    const cases = [
      ['2026-09-05 00:00:00-04:00', '2026-09-05T04:00:00.000Z'],
      ['2026-09-05 00Z', '2026-09-05T00:00:00.000Z'],
      ['2026-09-05 00:00:00Z', '2026-09-05T00:00:00.000Z'],
      ['2026-09-05 00:00:00+02:00', '2026-09-04T22:00:00.000Z'],
      ['2026-09-05T00:00:00+02:00', '2026-09-04T22:00:00.000Z'],
      ['2026-09-05T00:00:00 02:00', '2026-09-04T22:00:00.000Z'],
      ['2026-09-05 00:00:00 02:00', '2026-09-04T22:00:00.000Z'],
      ['2026-09-05T00:00:00 0230', '2026-09-04T21:30:00.000Z'],
      ['2026-09-05 00:00:00.123 02', '2026-09-04T22:00:00.123Z']
    ];

    cases.forEach(function (testCase) {
      it('normalizes ' + testCase[0], function () {
        const result = query({ find: { created_at: { $gte: testCase[0] } } }, {
          dateField: 'created_at', walker: {}
        });
        result.created_at.$gte.should.equal(testCase[1]);
      });
    });

    it('still rejects invalid dates', function () {
      (() => query({ find: { created_at: { $gte: '2026-99-05T00:00:00Z' } } }, {
        dateField: 'created_at', walker: {}
      })).should.throw(/Cannot parse/);
    });

    // BF-108: xDrip4iOS deletes readings in bulk with find[date][$in][]=<ms>, up to 50 at once.
    it('keeps a list of epoch timestamps under the date field', function () {
      const dates = [];
      for (let i = 0; i < 50; i++) { dates.push(String(1758600000000 + i * 300000)); }
      const result = query({ find: { type: 'sgv', date: { $in: dates } } }, {
        collection: 'entries', useEpoch: true
      });
      result.date.$in.should.eql(dates.map(Number));
      result.type.should.equal('sgv');
    });

    it('normalizes each date in a list on its own', function () {
      const result = query({
        find: { created_at: { $in: [cases[0][0], cases[6][0]], $nin: [cases[3][0]] } }
      }, { dateField: 'created_at', walker: {} });
      result.created_at.$in.should.eql([cases[0][1], cases[6][1]]);
      result.created_at.$nin.should.eql([cases[3][1]]);
    });

    it('rejects a list that holds an invalid date', function () {
      (() => query({ find: { created_at: { $in: ['2026-09-05T00:00:00Z', '2026-99-05T00:00:00Z'] } } }, {
        dateField: 'created_at', walker: {}
      })).should.throw(/Cannot parse/);
    });
  });

  // BF-224: find[created_at]=<date> with no operator means equality.
  describe('a plain value under the date field', function () {
    const iso = '2020-01-15T12:00:00.000Z';
    const opts = function () { return { dateField: 'created_at', walker: {} }; };
    const eq = query({ find: { created_at: { $eq: iso } } }, opts());

    it('is unchanged in the $eq form', function () {
      eq.should.eql({ created_at: { $eq: iso } });
    });

    [iso, '2020-01-15T12:00:00Z', '2020-01-15T12:00:00.000+00:00', '2020-01-15 12:00:00 00:00'].forEach(function (value) {
      it('reads the string ' + value + ' as the $eq form does', function () {
        query({ find: { created_at: value } }, opts()).should.eql(eq);
      });
    });

    it('counts as a date filter, so no default window is added', function () {
      const result = query({ find: { created_at: iso } }, opts());
      result.created_at.should.not.have.property('$gte');
    });

    it('still rejects an invalid date', function () {
      (() => query({ find: { created_at: '2026-99-05T00:00:00Z' } }, opts())).should.throw(/Cannot parse/);
    });

    it('applies to devicestatus, which names no walker', function () {
      query({ find: { created_at: iso } }, { collection: 'devicestatus', dateField: 'created_at' })
        .should.eql({ created_at: { $eq: iso } });
    });

    it('applies to profile startDate', function () {
      query({ find: { startDate: iso } }, { collection: 'profile', walker: {}, dateField: 'startDate' })
        .should.eql({ startDate: { $eq: iso } });
    });

    it('keeps a plain number as equality, with no default window', function () {
      query({ find: { date: 1579089600000 } }, { walker: {} }).should.eql({ date: 1579089600000 });
    });

    it('keeps an entries date walked to a number as equality', function () {
      query({ find: { date: '1579089600000' } }, { collection: 'entries', useEpoch: true })
        .should.eql({ date: 1579089600000 });
    });

    it('reads epoch text with walker: {} as the $eq form does', function () {
      query({ find: { date: '1579089600000' } }, { walker: {} })
        .should.eql(query({ find: { date: { $eq: '1579089600000' } } }, { walker: {} }));
    });

    it('leaves $gte and $in as they were', function () {
      query({ find: { created_at: { $gte: '2020-01-15T12:00:00Z' } } }, opts())
        .should.eql({ created_at: { $gte: iso } });
      query({ find: { created_at: { $in: ['2020-01-15T12:00:00Z', iso] } } }, opts())
        .should.eql({ created_at: { $in: [iso, iso] } });
    });
  });

  describe('schema-driven type coercion', function () {
    const fs = require('fs');
    const path = require('path');
    const qs = require('qs');
    const coercion = require('../lib/server/query-coercion');

    // Collections whose storage module asks query.js to type fields from the
    // schema. Each must still do so, and each must still be in the table.
    const WIRED = ['entries', 'treatments', 'devicestatus', 'profile', 'activity'];

    function find (collection, queryString, extra) {
      return query(qs.parse(queryString), Object.assign({ collection: collection }, extra || { }));
    }

    function treatments (queryString) {
      return find('treatments', queryString, { dateField: 'created_at' });
    }

    it('keeps a fractional bound on a number field instead of truncating it', function () {
      treatments('find[insulin][$gte]=1.5').insulin.$gte.should.equal(1.5);
      treatments('find[carbs][$gte]=7.5').carbs.$gte.should.equal(7.5);
      treatments('find[glucose][$lte]=99.5').glucose.$lte.should.equal(99.5);
    });

    it('converts a bound on an integer field without truncating it either', function () {
      // The value is a bound, not a stored value: `>= 1.5` on an integer field
      // means 2 and above, which truncating to 1 gets wrong.
      find('entries', 'find[noise][$gte]=1.5', { useEpoch: true }).noise.$gte.should.equal(1.5);
    });

    it('converts numeric filters that used to stay strings', function () {
      find('entries', 'find[delta][$gte]=1.5', { useEpoch: true }).delta.$gte.should.equal(1.5);
      treatments('find[duration][$gte]=30').duration.$gte.should.equal(30);
      treatments('find[rate][$gte]=0.5').rate.$gte.should.equal(0.5);
      const battery = find('devicestatus', 'find[uploader.battery][$lt]=50',
        { dateField: 'created_at' });
      battery['uploader.battery'].$lt.should.equal(50);
      const bolus = find('profile', 'find[loopSettings.maximumBolus][$gte]=2.5',
        { dateField: 'startDate' });
      bolus['loopSettings.maximumBolus'].$gte.should.equal(2.5);
    });

    it('converts booleans', function () {
      find('entries', 'find[isValid]=false', { useEpoch: true }).isValid.should.equal(false);
      find('entries', 'find[isValid]=TRUE', { useEpoch: true }).isValid.should.equal(true);
    });

    it('leaves a boolean spelled some other way alone', function () {
      find('entries', 'find[isValid]=yes', { useEpoch: true }).isValid.should.equal('yes');
    });

    it('converts every element of an $in list', function () {
      find('entries', 'find[sgv][$in][]=120&find[sgv][$in][]=140', { useEpoch: true })
        .sgv.$in.should.eql([120, 140]);
    });

    it('leaves operands that are not field values alone', function () {
      // `{$exists: 'true'}` is a yes/no question and `^3` is a pattern, not
      // readings. Converting either yields NaN, which $regex rejects outright
      // and MongoDB reads as true -- wrong to produce, either way.
      //
      // The $exists assertion is deliberately "was not turned into a number"
      // rather than "is still the string". BF-40 reads that operand as a
      // boolean, in a later pass and on every field whether or not the schema
      // types it. Pinning the exact string here would fail the day that lands,
      // over a difference this test is not about -- and this test IS about not
      // running a numeric conversion over an operand.
      const exists = find('devicestatus', 'find[uploader.battery][$exists]=true',
        { dateField: 'created_at' });
      (typeof exists['uploader.battery'].$exists === 'number').should.equal(false);
      treatments('find[duration][$regex]=^3').duration.$regex.should.equal('^3');
    });

    // The one non-value operand that DOES have a type. Leaving it as text
    // would have been a regression: origin/dev coerced it along with
    // everything else, so `$type=2` reached the server as the number 2 and
    // worked. As the string "2" it is rejected -- "Unknown type name alias: 2"
    // -- turning a working request into an HTTP 500. Measured on mongod 3.6.8
    // and 7.0.43.
    it('reads a $type operand as a BSON code, and leaves aliases alone', function () {
      find('entries', 'find[sgv][$type]=2', { useEpoch: true })
        .sgv.$type.should.equal(2);
      find('entries', 'find[sgv][$type]=number', { useEpoch: true })
        .sgv.$type.should.equal('number');
    });

    it('leaves fields the schema does not declare as strings', function () {
      treatments('find[madeUpField][$gte]=5').madeUpField.$gte.should.equal('5');
    });

    it('lets an explicit walker entry win over the schema', function () {
      // treatments turns `notes` into a regular expression: a search
      // affordance, not a claim about the field's type. The schema calls
      // `notes` a string, and must not take the entry back.
      const opts = query(qs.parse('find[notes]=/abc/i'), {
        collection: 'treatments'
        , dateField: 'created_at'
        , walker: { notes: query.parseRegEx }
      });
      opts.notes.should.be.instanceof(RegExp);
      opts.notes.source.should.equal('abc');
      opts.notes.flags.should.equal('i');
    });

    it('does not change behaviour when no collection is named', function () {
      // Callers that pass no collection keep the old assumption that `date`
      // and `sgv` are int-typed, and nothing else is converted.
      const opts = query(qs.parse('find[sgv][$gte]=120.5&find[delta][$gte]=1.5'), { });
      opts.sgv.$gte.should.equal(120);
      opts.delta.$gte.should.equal('1.5');
    });

    describe('the numeric date and sgv default (BF-106)', function () {
      // A storage module that sets no `walker` has always had `date` and
      // `sgv` read as numbers. Naming a collection keeps that for each of
      // the two fields its schema does not type.
      const activityOpts = require('../lib/server/activity').queryOpts;

      function activity (queryString) {
        return query(qs.parse(queryString), Object.assign({ }, activityOpts));
      }

      it('reads activity date and sgv bounds as numbers', function () {
        const q = activity('find[date][$gte]=1695600000000&find[sgv][$lt]=180');
        q.date.$gte.should.equal(1695600000000);
        q.sgv.$lt.should.equal(180);
      });

      it('does not truncate a fractional bound', function () {
        activity('find[sgv][$gte]=119.5').sgv.$gte.should.equal(119.5);
      });

      it('reads each element of an $in list', function () {
        activity('find[sgv][$in][]=100&find[sgv][$in][]=120').sgv.$in.should.eql([100, 120]);
      });

      it('leaves every other activity field as text', function () {
        const q = activity('find[steps][$gte]=10&find[activitylevel]=12345');
        q.steps.$gte.should.equal('10');
        q.activitylevel.should.equal('12345');
      });

      it('reads devicestatus sgv as a number, and date from the schema', function () {
        const q = find('devicestatus', 'find[sgv][$gte]=120&find[date][$gte]=1.5', { dateField: 'created_at' });
        q.sgv.$gte.should.equal(120);
        q.date.$gte.should.equal(1.5);
      });

      it('keeps devicestatus text fields as text', function () {
        find('devicestatus', 'find[device]=12345', { dateField: 'created_at' }).device.should.equal('12345');
      });

      it('gives nothing to a caller that passes walker: {}, as profile does', function () {
        const q = find('profile', 'find[date][$gte]=5&find[sgv][$gte]=6', { dateField: 'startDate', walker: { } });
        q.date.$gte.should.equal('5');
        q.sgv.$gte.should.equal('6');
      });

      it('lets an explicit walker replace it, as treatments does', function () {
        const q = find('treatments', 'find[sgv][$gte]=120', { dateField: 'created_at', walker: { notes: query.parseRegEx } });
        q.sgv.$gte.should.equal('120');
      });
    });

    describe('the table and the code that uses it', function () {
      it('has an entry for every collection wired to it', function () {
        WIRED.forEach(function (collection) {
          coercion.knows(collection).should.equal(true, collection + ' is missing from the table');
        });
      });

      it('is still asked for by every wired storage module', function () {
        WIRED.forEach(function (collection) {
          const source = fs.readFileSync(
            path.join(__dirname, '..', 'lib', 'server', collection + '.js'), 'utf8');
          source.should.match(new RegExp("collection: '" + collection + "'"),
            collection + '.js no longer names its collection');
        });
      });

      it('declares only types the query layer acts on', function () {
        const kinds = new Set();
        Object.keys(coercion.table.collections).forEach(function (collection) {
          const fields = coercion.table.collections[collection];
          Object.keys(fields).forEach(function (field) { kinds.add(fields[field]); });
        });
        Array.from(kinds).sort().should.eql(['boolean', 'integer', 'number']);
      });
    });
  });

  function withRefuseUnsafe (fn) {
    process.env[safeRegex.REFUSE_UNSAFE_ENV] = 'true';
    try { return fn(); } finally { delete process.env[safeRegex.REFUSE_UNSAFE_ENV]; }
  }

  it('rejects the patterns the backtracking check refuses before they reach MongoDB', function () {
    withRefuseUnsafe(function () {
      (() => safeRegex.validateQuery({ notes: { $regex: shapes.repeatedGroup('a') } }))
        .should.throw({ code: 'UNSAFE_REGEX' });
      (() => safeRegex.validateQuery({ notes: { $regex: shapes.repeatedChoice('a', 'aa') } }))
        .should.throw({ code: 'UNSAFE_REGEX' });
    });
  });

  it('screens caller patterns by default and supports an explicit compatibility setting', function () {
    const name = safeRegex.REFUSE_UNSAFE_ENV;
    const previous = process.env[name];
    const pattern = nestedQuantifier('x');
    try {
      delete process.env[name];
      (() => safeRegex.validate(pattern)).should.throw({ code: 'UNSAFE_REGEX' });
      for (const value of ['true', 'on', '', 'unexpected']) {
        process.env[name] = value;
        (() => safeRegex.validate(pattern)).should.throw({ code: 'UNSAFE_REGEX' });
      }
      for (const value of ['false', 'OFF']) {
        process.env[name] = value;
        safeRegex.validate(pattern).should.equal(pattern);
        (() => safeRegex.validate(shapes.overLength(safeRegex.MAX_PATTERN_LENGTH)))
          .should.throw({ code: 'UNSAFE_REGEX' });
      }
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });

  it('distinguishes single-character alternatives from overlapping or nested choices', function () {
    for (const pattern of ['^([A-Z]|[a-z])+[/-][AB]$', '^(?:A|B)+$', '^[+|()]+$', '^Sensor\\+']) {
      safeRegex.validate(pattern).should.equal(pattern);
    }
    for (const pattern of [shapes.repeatedChoice('[A-Z]', '[A-F]'), shapes.repeatedChoice('a', 'aa'),
      shapes.group(shapes.group('a|aa')) + '+', shapes.repeatedGroup('x')]) {
      (() => safeRegex.validate(pattern)).should.throw({ code: 'UNSAFE_REGEX' });
    }
  });

  it('returns query validation errors for malformed caller patterns and shorthand flags', function () {
    (() => safeRegex.validate('^(A|a)+$', 'i')).should.throw({ code: 'UNSAFE_REGEX' });
    (() => safeRegex.validate('Sensor', ['i'])).should.throw({ code: 'UNSAFE_REGEX' });
    (() => safeRegex.validate('[')).should.throw({ code: 'UNSAFE_REGEX' });
    (() => query.parseRegEx('/Sensor/ii')).should.throw({ code: 'UNSAFE_REGEX' });
  });

  it('refuses a pattern over the length limit whether or not the check is on', function () {
    var long = shapes.overLength(safeRegex.MAX_PATTERN_LENGTH);
    (() => safeRegex.validate(long)).should.throw({ code: 'UNSAFE_REGEX' });
    (() => safeRegex.validateGenerated(long)).should.throw({ code: 'UNSAFE_REGEX' });
    (() => safeRegex.validateQuery({ dateString: { $regex: new RegExp(long) } }))
      .should.throw({ code: 'UNSAFE_REGEX' });
  });

  it('keeps ordinary regular expression filters working', function () {
    safeRegex.validateQuery({ notes: { $regex: '^Correction' } });
    query.parseRegEx('/^Correction/i').should.eql(/^Correction/i);
  });

  function nestedQuantifier (term) {
    return shapes.repeatedGroup(term);
  }

  it('checks a compiled RegExp under $regex by its source', function () {
    // /api/v1/times and /slice build this shape: a RegExp for the prefix and
    // an $in list of RegExp, not strings.
    var built = { dateString: { $in: [new RegExp('^2014-07.*T09')], $regex: new RegExp('^2014-07') } };
    safeRegex.validateQuery(built).should.equal(built);
    query({ find: built }, { useEpoch: true }).dateString.$regex.should.be.instanceof(RegExp);

    // A RegExp the server built is held to the length limit only, with the
    // check for caller-written patterns on or off.
    withRefuseUnsafe(function () {
      var generated = { dateString: { $regex: new RegExp('^2017-11.*T(20|22)*') } };
      safeRegex.validateQuery(generated).should.equal(generated);
    });
  });

  it('reads the caller time limit from the environment when the query is built', function () {
    var cursor = { maxTimeMS: function (value) { this.timeout = value; return this; } };
    process.env.MONGO_USER_REGEX_MAX_TIME_MS = '7';
    try {
      query.withRegexTimeout(cursor, { notes: { $regex: '^a' } }, true);
    } finally {
      delete process.env.MONGO_USER_REGEX_MAX_TIME_MS;
    }
    cursor.timeout.should.equal(7);
  });

  describe('API v1 answers for the regular-expression guards', function () {
    var sendQueryValidationError = require('../lib/api/shared/query-error');

    function fakeRes () {
      return {
        status: function (code) { this.code = code; return this; }
        , json: function (body) { this.body = body; return this; }
      };
    }

    it('answers a refused pattern with 400 and the guard\'s message', function () {
      var res = fakeRes();
      var err;
      withRefuseUnsafe(function () {
        try { safeRegex.validate(nestedQuantifier('x')); } catch (e) { err = e; }
      });
      sendQueryValidationError(res, err).should.equal(true);
      res.code.should.equal(400);
      res.body.should.eql({ status: 400, message: 'Regular expression may cause excessive backtracking' });
    });

    it('answers a query stopped at the time limit with 503 and no driver text', function () {
      var res = fakeRes();
      var err = new Error('Executor error during find command :: caused by :: operation exceeded time limit');
      err.code = 50;
      err.codeName = 'MaxTimeMSExpired';
      sendQueryValidationError(res, err).should.equal(true);
      res.code.should.equal(503);
      res.body.should.eql({ status: 503, message: 'Query took too long' });
    });

    it('leaves other errors to the caller', function () {
      var res = fakeRes();
      sendQueryValidationError(res, new Error('connection reset')).should.equal(false);
      (res.code === undefined).should.equal(true);
    });
  });

  it('rejects oversized regular expressions', function () {
    (() => safeRegex.validate(shapes.overLength(safeRegex.MAX_PATTERN_LENGTH)))
      .should.throw({ code: 'UNSAFE_REGEX' });
  });

  it('applies the shared MongoDB query timeout to cursors', function () {
    var cursor = {
      maxTimeMS: function (value) {
        this.timeout = value;
        return this;
      }
    };

    query.withMaxTimeMS(cursor).should.equal(cursor);
    cursor.timeout.should.equal(query.MAX_USER_REGEX_TIME_MS);
  });

  it('does not time-limit queries without regular expressions', function () {
    var cursor = { maxTimeMS: function () { throw new Error('unexpected timeout'); } };
    query.withRegexTimeout(cursor, { date: { $gte: 1 } }, true).should.equal(cursor);
  });

  it('allows a few sequential quantified patterns to reach the bounded query path', function () {
    var pattern = shapes.optionalRun('a', safeRegex.MAX_UNBOUNDED_QUANTIFIERS, 'b');
    safeRegex.validate(pattern);
    query.hasRegex({ notes: { $regex: pattern } }).should.equal(true);
  });

  it('detects native regular expressions in user-controlled queries', function () {
    var pattern = query.parseRegEx('/' + shapes.optionalRun('a', safeRegex.MAX_UNBOUNDED_QUANTIFIERS, 'b') + '/');
    pattern.should.be.instanceof(RegExp);
    query.hasRegex({ notes: pattern }).should.equal(true);
    query.hasRegex({ nested: [{ notes: pattern }] }).should.equal(true);
  });

  it('walks a query with a cycle in it once, as the query leaf walker does', function () {
    var plain = { date: { $gte: 1 } };
    plain.self = plain;
    query.hasRegex(plain).should.equal(false);
    safeRegex.validateQuery(plain).should.equal(plain);

    var looped = { notes: { $regex: '^Correction' } };
    looped.notes.back = looped;
    query.hasRegex(looped).should.equal(true);
    looped.notes.$regex = shapes.overLength(safeRegex.MAX_PATTERN_LENGTH);
    (() => safeRegex.validateQuery(looped)).should.throw({ code: 'UNSAFE_REGEX' });
  });
});
