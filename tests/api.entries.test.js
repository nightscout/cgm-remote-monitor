'use strict';

var request = require('supertest');
var load = require('./fixtures/load');
var bootevent = require('../lib/server/bootevent');
var language = require('../lib/language')();

require('should');

const FIVE_MINUTES=1000*60*5;

describe('Entries REST api', function ( ) {
  var entries = require('../lib/api/entries/');
  var self = this;
  var known = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';

  this.timeout(10000);
  before(function (done) {
    delete process.env.API_SECRET;
    process.env.API_SECRET = 'this is my long pass phrase';
    self.env = require('../lib/server/env')( );
    self.env.settings.authDefaultRoles = 'readable';
    self.wares = require('../lib/middleware/')(self.env);
    self.archive = null;
    self.app = require('express')( );
    require('../lib/middleware/configure-request')(self.app);
    self.app.enable('api');
    bootevent(self.env, language).boot(function booted (ctx) {
      self.app.use('/', entries(self.app, self.wares, ctx, self.env));
      self.archive = require('../lib/server/entries')(self.env, ctx);
      self.ctx = ctx;
      done();
    });
  });

  beforeEach(function (done) {
    var creating = load('json');

    for (let i = 0; i < 20; i++) {
      const e = {type: 'sgv', sgv: 100, date: Date.now()};
      e.date = e.date - FIVE_MINUTES * i;
      creating.push(e);
    }    creating = creating.sort((a, b) => a.date - b.date);

    function setupDone() {
      console.log('Setup complete');
      done();
    }

    function waitForASecond() {
      // wait for event processing of cache entries to actually finish
      setTimeout(function() {
        setupDone();
       }, 100);
    }

    self.archive.create(creating, waitForASecond);

  });

  afterEach(async function () {
    await self.archive( ).deleteMany({ });
  });

  after(async function () {
    await self.archive( ).deleteMany({ });
  });

  it('replays Connect Dexcom backfill over legacy entries without duplicate timestamps', async function () {
    const assert = require('node:assert/strict');
    const source = require('nightscout-connect/lib/sources/dexcomshare');
    const {createRequire} = require('node:module');
    const connectorRequire = createRequire(require.resolve('nightscout-connect'));
    const driver = source({shareAccountName:'owned-user',sharePassword:'owned-password'}, connectorRequire('axios'));
    const first = Date.UTC(2020,5,1,12), second = first + FIVE_MINUTES;
    const create = docs => new Promise((resolve,reject)=>self.archive.create(docs,(err,result)=>err ? reject(err) : resolve(result)));
    await create([{type:'sgv',sgv:100,date:first,dateString:new Date(first).toISOString(),device:'share2',trend:4,direction:'Flat'}]);
    const original = await self.archive().findOne({type:'sgv',date:first});
    assert.ok(original);
    const readings = [{Value:100,WT:'/Date('+first+')/',Trend:4},{Value:101,WT:'/Date('+second+')/',Trend:4}];
    let secondId;
    for(let cycle=0;cycle<2;cycle++) {
      await create(driver.transformGlucose(readings).entries);
      const stored = await self.archive().find({type:'sgv',date:{$in:[first,second]}}).sort({date:1}).toArray();
      assert.equal(stored.length,2,'Overlap updates the existing reading instead of inserting a duplicate');
      assert.equal(String(stored[0]._id),String(original._id));
      assert.deepEqual(stored.map(entry=>entry.sgv),[100,101]);
      assert.ok(stored.every(entry=>entry.device==='nightscout-connect'));
      if(secondId) assert.equal(String(stored[1]._id),secondId);
      secondId=String(stored[1]._id);
    }
  });

  // keep this test pinned at or near the top in order to validate all
  // entries successfully uploaded. if res.body.length is short of the
  // expected value, it may indicate a regression in the create
  // function callback logic in entries.js.
  it('gets requested number of entries', function (done) {
    var count = 30;
    request(self.app)
      .get('/entries.json?find[dateString][$gte]=2014-07-19&count=' + count)
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        res.body.should.be.instanceof(Array).and.have.lengthOf(count);
        done();
      });
  });

  it('gets default number of entries', function (done) {
    var defaultCount = 10;
    request(self.app)
      .get('/entries/sgv.json?find[dateString][$gte]=2014-07-19&find[dateString][$lte]=2014-07-20')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        res.body.should.be.instanceof(Array).and.have.lengthOf(defaultCount);
        done( );
      });
  });

  it('gets entries in right order', function (done) {
    var defaultCount = 10;
    request(self.app)
      .get('/entries/sgv.json?find[dateString][$gte]=2014-07-19&find[dateString][$lte]=2014-07-20')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        res.body.should.be.instanceof(Array).and.have.lengthOf(defaultCount);

        var array = res.body;
        var firstEntry = array[0];
        var secondEntry = array[1];

        firstEntry.date.should.be.above(secondEntry.date);

        done( );
      });
  });

  it('gets entries in right order without type specifier', function (done) {
    var defaultCount = 10;
    request(self.app)
      .get('/entries.json')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        res.body.should.be.instanceof(Array).and.have.lengthOf(defaultCount);

        var array = res.body;
        var firstEntry = array[0];
        var secondEntry = array[1];

        firstEntry.date.should.be.above(secondEntry.date);

        done( );
      });
  });

  /* The untyped cached read used to deep-clone the whole retained window before
   * slicing ten documents out of it. It now slices first and clones the slice.
   * The response must not move: cloning first cannot change what comes back, so
   * compare the two shapes at the HTTP layer rather than reasoning about it.
   */
  it('serves the same body whether or not the cache is cloned before slicing', function (done) {
    var ctx = self.ctx;
    var cheapRead = ctx.cache.getDataRef;
    var before = ctx.cache.entries.slice( );
    var beforeJson = JSON.stringify(ctx.cache.entries);

    request(self.app)
      .get('/entries.json?count=10')
      .expect(200)
      .end(function (err, sliced) {
        if (err) return done(err);

        // the shape this endpoint had before: clone the whole array, then slice
        ctx.cache.getDataRef = function (datatype) { return ctx.cache.getData(datatype); };

        request(self.app)
          .get('/entries.json?count=10')
          .expect(200)
          .end(function (err2, cloned) {
            ctx.cache.getDataRef = cheapRead;
            if (err2) return done(err2);

            sliced.body.should.be.instanceof(Array).and.have.lengthOf(10);
            sliced.body.should.eql(cloned.body);

            // and reading must not reorder, replace or write to the cache's
            // own documents
            ctx.cache.entries.should.have.lengthOf(before.length);
            for (var i = 0; i < before.length; i++) {
              (ctx.cache.entries[i] === before[i]).should.equal(true);
            }
            JSON.stringify(ctx.cache.entries).should.equal(beforeJson);
            done( );
          });
      });
  });

  it('/echo/ api shows query', function (done) {
    request(self.app)
      .get('/echo/entries/sgv.json?find[dateString][$gte]=2014-07-19&find[dateString][$lte]=2014-07-20')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        res.body.should.be.instanceof(Object);
        res.body.query.should.be.instanceof(Object);
        res.body.input.should.be.instanceof(Object);
        res.body.input.find.should.be.instanceof(Object);
        res.body.storage.should.equal('entries');
        done( );
      });
  });

  it('/slice/ can slice time', function (done) {
    var app = self.app;
    request(app)
      .get('/slice/entries/dateString/sgv/2014-07.json?count=20')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        res.body.should.be.instanceof(Array).and.have.lengthOf(20);
        done( );
      });
  });


  it('/times/echo can describe query', function (done) {
    var app = self.app;
    request(app)
      .get('/times/echo/2014-07/.*T{00..05}:.json?count=20&find[sgv][$gte]=160')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        res.body.should.be.instanceof(Object);
        res.body.req.should.have.property('query');
        res.body.should.have.property('pattern').with.lengthOf(6);
        done( );
      });
  });

  it('keeps other fields and same-field operators when composing a time pattern', async function () {
    const res = await request(self.app)
      .get('/times/echo/2014-07.json?find[dateString][$gte]=2014-07-17&find[sgv][$gte]=160')
      .expect(200);
    const find = res.body.req.query.find;
    find.dateString.$gte.should.equal('2014-07-17');
    find.dateString.$in.should.be.an.Array();
    find.sgv.$gte.should.equal('160');
  });

  it('refuses conflicting scalar filters instead of dropping the supplied constraint', async function () {
    await request(self.app)
      .get('/slice/entries/dateString/sgv/2014-07.json?find[dateString]=2014-07-17')
      .expect(400);
  });

  it('requires ordinary field components in slice paths', async function () {
    await request(self.app).get('/slice/entries/nested.name/sgv/2014-07.json').expect(200, []);
    await request(self.app).get('/slice/entries/nested..name/sgv/2014-07.json').expect(400);
  });

  it('/slice/ can slice with multiple prefix', function (done) {
    var app = self.app;
    request(app)
      .get('/slice/entries/dateString/sgv/2014-07-{17..20}.json?count=20')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        res.body.should.be.instanceof(Array).and.have.lengthOf(20);
        done( );
      });
  });

  it('/slice/ can slice time with prefix and no results', function (done) {
    var app = self.app;
    request(app)
      .get('/slice/entries/dateString/sgv/1999-07.json?count=20&find[sgv][$lte]=401')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        res.body.should.be.instanceof(Array).and.have.lengthOf(0);
        done( );
      });
  });

  it('/times/ can get modal times', function (done) {
    var app = self.app;
    request(app)
      .get('/times/2014-07-/{0..30}T.json?')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        res.body.should.be.instanceof(Array).and.have.lengthOf(10);
        done( );
      });
  });

  it('/times/ can get modal minutes and times', function (done) {
    var app = self.app;
    request(app)
      .get('/times/20{14..15}-07/T{09..10}.json?')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        res.body.should.be.instanceof(Array).and.have.lengthOf(10);
        done( );
      });
  });
  it('/times/ can get multiple prefixen and modal minutes and times', function (done) {
    var app = self.app;
    request(app)
      .get('/times/20{14..15}/T.*:{00..60}.json?')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        res.body.should.be.instanceof(Array).and.have.lengthOf(10);
        done( );
      });
  });

  describe('brace patterns are capped at 2000 expansions', function ( ) {
    // Six chained groups of ten alternatives: a million patterns.
    var million = '20' + '{0..9}'.repeat(6);

    function refused (url, done) {
      var started = Date.now();
      request(self.app)
        .get(url)
        .expect(400)
        .end(function (err, res) {
          if (err) return done(err);
          (Date.now() - started).should.be.below(500);
          res.body.status.should.equal(400);
          res.body.description.should.match(/at most 2000 patterns/);
          done( );
        });
    }

    it('/times/echo refuses a prefix that expands to a million patterns', function (done) {
      refused('/times/echo/' + million + '/T.json', done);
    });

    it('/times refuses a regex that expands to a million patterns', function (done) {
      refused('/times/2014/' + million + '.json', done);
    });

    it('/slice refuses a prefix that expands to a million patterns', function (done) {
      refused('/slice/entries/dateString/sgv/' + million + '.json', done);
    });

    it('/times/echo counts prefix and regex together', function (done) {
      // 100 prefixes and 60 regexes are each allowed; 6000 together are not.
      refused('/times/echo/20{00..99}/T{00..59}.json', done);
    });

    it('/times/echo refuses one pattern over the limit', function (done) {
      refused('/times/echo/{1..3}{1..667}/T.json', done);
    });

    it('/times/echo expands a pattern at the limit as before', function (done) {
      request(self.app)
        .get('/times/echo/{1..2}{000..999}/T.json')
        .expect(200)
        .end(function (err, res) {
          if (err) return done(err);
          res.body.pattern.should.eql(require('braces').expand('^{1..2}{000..999}.*T'));
          res.body.pattern.should.have.lengthOf(2000);
          done( );
        });
    });

    it('/times/echo expands the documented example as before', function (done) {
      request(self.app)
        .get('/times/echo/20{14..15}/T{13..18}:{00..15}.json')
        .expect(200)
        .end(function (err, res) {
          if (err) return done(err);
          res.body.pattern.should.have.lengthOf(192);
          res.body.pattern[0].should.equal('^2014.*T13:00');
          res.body.pattern[191].should.equal('^2015.*T18:15');
          done( );
        });
    });
  });

  describe('brace patterns are limited to 10 levels of nesting', function ( ) {
    function nested (depth, open, close) {
      return open.repeat(depth) + 'a' + close.repeat(depth);
    }

    function refused (url, done) {
      var started = Date.now();
      request(self.app)
        .get(url)
        .expect(400)
        .end(function (err, res) {
          if (err) return done(err);
          (Date.now() - started).should.be.below(500);
          res.body.status.should.equal(400);
          res.body.description.should.match(/at most 10 levels/);
          done( );
        });
    }

    it('/times/echo refuses a prefix nested 11 levels deep', function (done) {
      refused('/times/echo/' + nested(11, '{', '}') + '/T.json', done);
    });

    it('/times refuses a regex nested 11 levels deep', function (done) {
      refused('/times/2014/' + nested(11, '(', ')') + '.json', done);
    });

    it('/slice refuses a prefix nested 11 levels deep', function (done) {
      refused('/slice/entries/dateString/sgv/' + nested(11, '{', '}') + '.json', done);
    });

    it('/times/echo counts braces and parentheses together', function (done) {
      refused('/times/echo/2014/' + nested(6, '{(', ')}') + '.json', done);
    });

    it('/times/echo reads bracket expressions and quotes as text, as braces does', function (done) {
      refused('/times/echo/' + nested(11, '{[}]"}"', '}') + '/T.json', done);
    });

    it('/times/echo refuses a pattern nested 2000 levels deep, and the server answers afterwards', function (done) {
      refused('/times/echo/' + nested(2000, '{', '}') + '/T.json', function (err) {
        if (err) return done(err);
        request(self.app)
          .get('/times/echo/20{14..15}/T{13..18}:{00..15}.json')
          .expect(200)
          .end(function (err, res) {
            if (err) return done(err);
            res.body.pattern.should.have.lengthOf(192);
            done( );
          });
      });
    });

    it('/times/echo expands a pattern nested 10 levels deep as before', function (done) {
      var prefix = nested(10, '{', ',b}');
      request(self.app)
        .get('/times/echo/' + prefix + '/T.json')
        .expect(200)
        .end(function (err, res) {
          if (err) return done(err);
          res.body.pattern.should.eql(require('braces').expand('^' + prefix + '.*T'));
          done( );
        });
    });
  });

  // The uses in "Get one day data out of Nightscout"
  // (https://gist.github.com/bewest/dbe590ab131edfdddd4d988d58c25930) keep
  // their answers with the pattern limits in place.
  describe('the one-day queries keep working', function ( ) {
    function echoes (path, pattern) {
      it('/times/echo' + path + ' builds ' + pattern.length + ' pattern(s)', function (done) {
        request(self.app)
          .get('/times/echo' + path + '?count=1000')
          .expect(200)
          .end(function (err, res) {
            if (err) return done(err);
            res.body.pattern.should.eql(pattern);
            done( );
          });
      });
    }

    echoes('/2017-/11-23.csv', ['.*11-23']);
    echoes('/2017-/11-{1-3}.csv', ['.*11-{1-3}']);
    echoes('/2017-/11-[1-3].csv', ['.*11-[1-3]']);
    echoes('/2017-/11-*T{20,22,23,24,00,01,02,03,04,05,06,07,08}.csv',
      ['20', '22', '23', '24', '00', '01', '02', '03', '04', '05', '06', '07', '08']
        .map(function (h) { return '.*11-*T' + h; }));

    ['/times/2017-/11-23.json?count=1000', '/times/2017-11-23.json?count=1000'].forEach(function (path) {
      it(path + ' answers 200 with JSON', function (done) {
        request(self.app)
          .get(path)
          .expect(200)
          .end(function (err, res) {
            if (err) return done(err);
            res.body.should.be.an.Array();
            done( );
          });
      });
    });

    ['/times/2017-/11-23.csv?count=1000', '/times/2017-11-23.csv?count=1000'].forEach(function (path) {
      it(path + ' answers 200 with CSV', function (done) {
        request(self.app)
          .get(path)
          .expect('Content-Type', /text\/csv/)
          .expect(200, done);
      });
    });

    it('/echo/entries.json shows the date bounds as the query', function (done) {
      request(self.app)
        .get('/echo/entries.json?count=1000&find[dateString][$lt]=2017-11-24Z&find[dateString][$gte]=2017-11-23Z')
        .expect(200)
        .end(function (err, res) {
          if (err) return done(err);
          res.body.query.dateString.should.eql({ $lt: '2017-11-24Z', $gte: '2017-11-23Z' });
          done( );
        });
    });
  });

  it('/entries/current.json', function (done) {
    request(self.app)
      .get('/entries/current.json')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        res.body.should.be.instanceof(Array).and.have.lengthOf(1);
        res.body[0].sgv.should.equal(100);
        done();
      });
  });

  it('/entries/:id', function (done) {
    var app = self.app;
    self.archive.list({count: 10}, function(err, records) {
      var currentId = records.pop()._id.toString();
      request(app)
        .get('/entries/'+currentId+'.json')
        .expect(200)
        .end(function (err, res) {
          if (err) return done(err);
          res.body.should.be.instanceof(Array).and.have.lengthOf(1);
          res.body[0]._id.should.equal(currentId);
          done( );
        });
      });
    });

  it('/entries/:model', function (done) {
    var app = self.app;
    request(app)
      .get('/entries/sgv/.json?count=10&find[dateString][$gte]=2014')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        res.body.should.be.instanceof(Array).and.have.lengthOf(10);
        done( );
      });
  });

  it('disallow POST by readable /entries/preview', function (done) {
    request(self.app)
      .post('/entries/preview.json')
      .send(load('json'))
      .expect(401)
      .end(function () {
        // res.body.should.be.instanceof(Array).and.have.lengthOf(30);
        done();
      });
  });

  it('disallow deletes unauthorized', function (done) {
    var app = self.app;

    request(app)
      .delete('/entries/sgv?find[dateString][$gte]=2014-07-19&find[dateString][$lte]=2014-07-20')
      .expect(401)
      .end(function (err) {
        if (err) {
          done(err);
        } else {
          request(app)
            .get('/entries/sgv.json?find[dateString][$gte]=2014-07-19&find[dateString][$lte]=2014-07-20')
            .expect(200)
            .end(function (err, res) {
              if (err) return done(err);
              res.body.should.be.instanceof(Array).and.have.lengthOf(10);
              done();
            });
        }
      });
  });

  it('post an entry, query, delete, verify gone', function (done) {
    // insert a glucose entry - needs to be unique from example data
    console.log('Inserting glucose entry')
    request(self.app)
      .post('/entries/')
      .set('api-secret', known || '')
      .send({
        "type": "sgv", "sgv": "199", "dateString": "2014-07-20T00:44:15.000-07:00"
        , "date": 1405791855000, "device": "dexcom", "direction": "NOT COMPUTABLE"
      })
      .expect(200)
      .end(function (err) {
        if (err) {
          done(err);
        } else {
          // make sure treatment was inserted successfully
          console.log('Ensuring glucose entry was inserted successfully');
          request(self.app)
            .get('/entries.json?find[dateString][$gte]=2014-07-20&count=100')
            .set('api-secret', known || '')
            .expect(200)
            .expect(function (response) {
              var entry = response.body[0];
              entry.sgv.should.equal('199');
              entry.utcOffset.should.equal(-420);
            })
            .end(function (err) {
              if (err) {
                done(err);
              } else {
                // delete the glucose entry
                console.log('Deleting test glucose entry');
                request(self.app)
                  .delete('/entries.json?find[dateString][$gte]=2014-07-20&count=100')
                  .set('api-secret', known || '')
                  .expect(200)
                  .end(function (err) {
                    if (err) {
                      done(err);
                    } else {
                      // make sure it was deleted
                      console.log('Testing if glucose entry was deleted');
                      request(self.app)
                        .get('/entries.json?find[dateString][$gte]=2014-07-20&count=100')
                        .set('api-secret', known || '')
                        .expect(200)
                        .expect(function (response) {
                          response.body.length.should.equal(0);
                        })
                        .end(done);
                    }
                  });
              }
            });
        }
      });
  });

  it('post multiple entries, query, delete, verify gone', function (done) {
    // insert a glucose entry - needs to be unique from example data
    console.log('Inserting glucose entry')
    request(self.app)
      .post('/entries/')
      .set('api-secret', known || '')
      .send([{
        "type": "sgv", "sgv": "199", "dateString": "2014-07-20T00:44:15.000-07:00"
        , "date": 1405791855000, "device": "dexcom", "direction": "NOT COMPUTABLE"
      }, {
        "type": "sgv", "sgv": "200", "dateString": "2014-07-20T00:44:15.001-07:00"
        , "date": 1405791855001, "device": "dexcom", "direction": "NOT COMPUTABLE"
      }])
      .expect(200)
      .end(function (err) {
        if (err) {
          done(err);
        } else {
          // make sure treatment was inserted successfully
          console.log('Ensuring glucose entry was inserted successfully');
          request(self.app)
            .get('/entries.json?find[dateString][$gte]=2014-07-20&count=100')
            .set('api-secret', known || '')
            .expect(200)
            .expect(function (response) {
              var entry = response.body[0];
              response.body.length.should.equal(2);
              entry.sgv.should.equal('200');
              entry.utcOffset.should.equal(-420);
            })
            .end(function (err) {
              if (err) {
                done(err);
              } else {
                // delete the glucose entry
                console.log('Deleting test glucose entry');
                request(self.app)
                  .delete('/entries.json?find[dateString][$gte]=2014-07-20&count=100')
                  .set('api-secret', known || '')
                  .expect(200)
                  .end(function (err) {
                    if (err) {
                      done(err);
                    } else {
                      // make sure it was deleted
                      console.log('Testing if glucose entries were deleted');
                      request(self.app)
                        .get('/entries.json?find[dateString][$gte]=2014-07-20&count=100')
                        .set('api-secret', known || '')
                        .expect(200)
                        .expect(function (response) {
                          response.body.length.should.equal(0);
                        })
                        .end(done);
                    }
                  });
              }
            });
        }
      });
  });

  // BF-108: xDrip4iOS deletes readings in bulk by listing their dates.
  it('deletes the readings listed under find[date][$in] and no others', async function () {
    const dates = [1405878255000, 1405878555000, 1405878855000];
    const window = '/entries.json?find[date][$gte]=' + dates[0] + '&find[date][$lte]=' + dates[2] + '&count=100';
    await request(self.app)
      .post('/entries/')
      .set('api-secret', known || '')
      .send(dates.map(function (date, i) {
        return { type: 'sgv', sgv: 120 + i, date: date, device: 'dexcom', direction: 'Flat' };
      }))
      .expect(200);

    const before = await request(self.app).get(window).set('api-secret', known || '').expect(200);
    before.body.length.should.equal(3);

    await request(self.app)
      .delete('/entries.json?find[type]=sgv&find[date][$in][]=' + dates[0] + '&find[date][$in][]=' + dates[2])
      .set('api-secret', known || '')
      .expect(200);

    const after = await request(self.app).get(window).set('api-secret', known || '').expect(200);
    after.body.map(function (entry) { return entry.date; }).should.eql([dates[1]]);
  });

  // ============================================================
  // Single object input tests - validates response format
  // ============================================================

  it('post single entry returns array with one item', function (done) {
    var now = Date.now();
    var dateString = new Date(now).toISOString();
    
    request(self.app)
      .post('/entries/')
      .set('api-secret', known || '')
      .send({
        type: 'sgv',
        sgv: 142,
        date: now,
        dateString: dateString,
        device: 'test-device',
        direction: 'Flat'
      })
      .expect(200)
      .end(function (err, res) {
        if (err) {
          return done(err);
        }
        // Response should be an array even for single object input
        res.body.should.be.instanceof(Array);
        res.body.length.should.be.above(0);
        res.body[0].should.have.property('_id');
        res.body[0].sgv.should.equal(142);
        res.body[0].type.should.equal('sgv');
        res.body[0].direction.should.equal('Flat');

        // Clean up
        request(self.app)
          .delete('/entries.json?find[date]=' + now)
          .set('api-secret', known || '')
          .expect(200)
          .end(done);
      });
  });

  it('post empty array returns empty result', function (done) {
    request(self.app)
      .post('/entries/')
      .set('api-secret', known || '')
      .send([])
      .expect(200)
      .end(function (err, res) {
        if (err) {
          return done(err);
        }
        // Empty input should return success with empty or minimal response
        res.body.should.be.instanceof(Array);
        res.body.length.should.equal(0);
        done();
      });
  });

  /* The cached read hands out copies, not the cache's documents. If it ever
   * hands out the documents themselves, the `mills` fill-in below it writes
   * straight into the cache — so seed a document with no `mills` and check the
   * cache still has none after the read.
   */
  it('does not write to the cached documents while serving a read', function (done) {
    var ctx = self.ctx;
    var assert = require('node:assert/strict');
    var ObjectId = require('mongodb').ObjectId;
    var seeded = {
      _id: new ObjectId( )
      , type: 'sgv'
      , sgv: 123
      , date: Date.now( ) + 60000
      , dateString: new Date(Date.now( ) + 60000).toISOString( )
    };
    ctx.bus.emit('data-update', { type: 'entries', op: 'update', changes: [seeded] });

    function cachedSeed () {
      return ctx.cache.entries.find(function (entry) {
        return String(entry._id) === String(seeded._id);
      });
    }

    var cached = cachedSeed();
    assert.ok(cached, 'seeded entry should be in the cache');
    cached.should.not.have.property('mills');
    var count = ctx.cache.entries.length;

    request(self.app)
      .get('/entries.json?count=' + count)
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        var served = res.body.find(function (entry) {
          return entry.sgv === 123 && entry.date === seeded.date;
        });
        assert.ok(served, 'seeded entry should be served');
        served.sgv.should.equal(123);
        served.mills.should.equal(seeded.date);
        var cachedAfter = cachedSeed();
        assert.ok(cachedAfter, 'seeded entry should remain in the cache');
        cachedAfter.should.not.have.property('mills');
        done( );
      });
  });

});
