'use strict';

const moment = require('moment');

const consts = require('../../constants');
const normalizeDeleteStatus = require('../shared/delete-status');
const writePayload = require('../shared/write-payload');
const batchReply = require('../shared/batch-reply');
const sendQueryValidationError = require('../shared/query-error');
const { isUnrepresentable, UNREPRESENTABLE_MESSAGE, UNREPRESENTABLE_READ_MESSAGE } = require('../../storage/failures');
const safeRegex = require('../../server/safe-regex');
const braces = require('braces');
const expand = braces.expand;

// A 24-hex id, in either case, as every other v1 path accepts it.
const isId = require('../../server/object-id-forms').isHexId;
const writeValidation = require('../../server/write-validation');
const writeIntent = require('../../storage/write-intent');

// The most regular expressions one /times or /slice request may expand to.
// Each brace group multiplies the count, and every pattern is compiled and
// sent to the database, so the count is checked before anything is expanded.
// A whole day of minutes, {00..23}:{00..59}, is 1440.
const MAX_BRACE_PATTERNS = 2000;

// The deepest a /times or /slice pattern may nest brace groups and
// parentheses.  braces walks its parsed tree recursively, and so does
// count_patterns, so the depth is checked on the text before either runs.
// The documented examples do not nest at all; {a,{b,c}} is two levels.
const MAX_BRACE_DEPTH = 10;

/**
 * @module Entries
 * Entries module
 */

/**
 * @method configure
 * Configure the entries module, given an existing express app, common
 * middlewares, and the global app's `ctx`.
 * @param Express app  The express app we'll mount onto.
 * @param Object wares Common middleware used by lots of apps.
 * @param Object ctx The global ctx with all modules, storage, and event buses
 * configured.
 */
function configure (app, wares, ctx, env) {
  // default storage biased towards entries.
  const entries = ctx.entries;
  const express = require('express')
    , api = express.Router();

  // invoke common middleware
  api.use(wares.sendJSONStatus);
  // text body types get handled as raw buffer stream
  api.use(wares.rawParser);
  // json body types get handled as parsed json
  api.use(wares.uploadJsonParser);
  // also support url-encoded content-type
  api.use(wares.urlencodedParser);
  // text body types get handled as raw buffer stream
  // shortcut to use extension to specify output content-type
  api.use(wares.extensions([
        'json', 'svg', 'csv', 'txt', 'png', 'html', 'tsv'
    ]));

  api.use(ctx.authorization.isPermitted('api:entries:read'));
  // Response records are already materialized. Preserve type/default mutation
  // and legacy date de-normalization without wrapping them in streams.
  function force_typed_data (opts) {
    return function (data) {
      if (!data.type && opts.type) data.type = opts.type;
      if (env.settings.deNormalizeDates && data.dateString && Object.prototype.hasOwnProperty.call(data, 'utcOffset')) {
        data.dateString = moment(data.dateString).utcOffset(data.utcOffset).toISOString(true);
        delete data.utcOffset;
      }
      return data;
    };
  }

  // check for last modified from in-memory data
  function ifModifiedSinceCTX (req, res, next) {

    var lastEntry = ctx.ddata.sgvs.length > 0 ? ctx.ddata.sgvs[ctx.ddata.sgvs.length - 1] : null;
    var lastEntryDate = null;

    if (lastEntry != null) {
      lastEntryDate = new Date(ctx.ddata.sgvs[ctx.ddata.sgvs.length - 1].mills);
      res.setHeader('Last-Modified', lastEntryDate.toUTCString());
    }

    var ifModifiedSince = req.get('If-Modified-Since');
    if (!ifModifiedSince) {
      return next();
    }

    // console.log('CGM Entry request with If-Modified-Since: ', ifModifiedSince);

    if (lastEntryDate && lastEntryDate.getTime() <= Date.parse(ifModifiedSince)) {
      console.log('Sending Not Modified');
      res.status(304).send({
        status: 304
        , message: 'Not modified'
        , type: 'internal'
      });
      return;
    }

    return next();
  }

  // A multitenant storage refusal is answered by the tenant app (503 with
  // Retry-After), not as a storage fault: a suspended operation window, or a
  // PostgreSQL write that committed nothing (STORAGE_TIMEOUT, STORAGE_BUSY:
  // lib/storage/postgres-connection.js), or whose COMMIT reply was lost
  // (STORAGE_COMMIT_UNKNOWN). Single-tenant MongoDB errors carry
  // none of these codes, so they are answered as before.
  function multitenantRefusal (err) {
    if (err.code === 'LIFECYCLE_WINDOW_SUSPENDED') return require('../../tenant-lifecycle/generation-scope').isSuspension(err);
    if (err.code === 'LIFECYCLE_WINDOW_SCOPE_INVALID') return require('../../tenant-lifecycle/generation-scope').isWithdrawal(err);
    return err.code === 'STORAGE_TIMEOUT' || err.code === 'STORAGE_BUSY' || err.code === 'STORAGE_COMMIT_UNKNOWN';
  }

  /**
    * @method format_entries
    * A final middleware to send payloads assembled by previous middlewares
    * out to the http client.
    * We expect a payload to be attached to `res.entries`.
    // Middleware to format any response involving entries.
    */
  function format_entries (req, res, next) {
    // deduce what type of records we might expect
    var type_params = {
      type: (req.query && req.query.find && req.query.find.type &&
          req.query.find.type !== req.params.model) ?
        req.query.find.type : req.params.model
    };

    // f there's been some error, report that
    if (res.entries_err) {
      if (multitenantRefusal(res.entries_err)) return next(res.entries_err);
      // A filter the v1 query guards refused is the caller's error, not a
      // storage fault, and must not be reported as one.
      if (sendQueryValidationError(res, res.entries_err)) return;
      // A multitenant 54000 on a read: the typed refusal names the query (D4).
      if (isUnrepresentable(res.entries_err)) {
        return res.status(consts.HTTP_BAD_REQUEST).json({ status: consts.HTTP_BAD_REQUEST, message: UNREPRESENTABLE_READ_MESSAGE });
      }
      return res.sendJSONStatus(res, consts.HTTP_INTERNAL_ERROR, 'Mongo Error', res.entries_err);
    }

    // IF-Modified-Since support

    function compare (a, b) {
      var a_field = a.mills ? a.mills : a.date;
      var b_field = b.mills ? b.mills : b.date;

      if (a_field > b_field)
        return -1;
      if (a_field < b_field)
        return 1;
      return 0;
    }    res.entries.sort(compare);

    var lastEntry = res.entries.length > 0 ? res.entries[0] : null;
    var lastEntryDate = null;


    if (lastEntry != null) {
      if (lastEntry.mills) lastEntryDate = new Date(lastEntry.mills);
      if (!lastEntry.mills && lastEntry.date) lastEntryDate = new Date(lastEntry.date);
      res.setHeader('Last-Modified', lastEntryDate.toUTCString());
    }

    var ifModifiedSince = req.get('If-Modified-Since');

    if (lastEntryDate !== null && ifModifiedSince !== null && lastEntryDate.getTime() <= new Date(ifModifiedSince).getTime()) {
      console.log('If-Modified-Since: ' + new Date(ifModifiedSince) + ' Last-Modified', lastEntryDate);
      res.status(304).send({
        status: 304
        , message: 'Not modified'
        , type: 'internal'
      });
      return;
    }

    function formatWithSeparator (data, separator) {
      if (data === null || data.constructor !== Array || data.length == 0) return "";

      var outputdata = [];
      data.forEach(function(e) {
        var entry = {
          "dateString": e.dateString
          , "date": e.date
          , "sgv": e.sgv
          , "direction": e.direction
          , "device": e.device
        };
        outputdata.push(entry);
      });

      var fields = Object.keys(outputdata[0]);
      var replacer = function(key, value) {
        return value === null ? '' : value
      }
      var csv = outputdata.map(function(row) {
        return fields.map(function(fieldName) {
          return JSON.stringify(row[fieldName], replacer)
        }).join(separator)
      });
      return csv.join('\r\n');
    }

    // console.log(JSON.stringify(req.headers));

    // Transform only when producing a response, after the conditional 304 path.
    function output () { return res.entries.map(force_typed_data(type_params)); }
    return res.format({
      'text/plain': function () { res.send(formatWithSeparator(output(), '\t')); },
      'text/tab-separated-values': function () { res.send(formatWithSeparator(output(), '\t')); },
      'text/csv': function () { res.send(formatWithSeparator(output(), ',')); },
      'application/json': function () { res.json(output()); },
      'default': function () { res.json(output()); }
    });
  }

  /**
   * @method format_post_response
   * Simple middleware to format POST response as JSON array
   * Unlike format_entries, this doesn't support content negotiation
   * and always returns JSON, which is appropriate for POST responses
   */
  function format_post_response (req, res, next) {
    // If there's been some error, report that
    if (res.entries_err) {
      if (multitenantRefusal(res.entries_err)) return next(res.entries_err);
      if (sendQueryValidationError(res, res.entries_err)) return;
      // A multitenant value the storage cannot hold (C3(4), C4(8)): the
      // tenant ports' typed 400. MongoDB error codes are numbers, never '54000'.
      if (isUnrepresentable(res.entries_err)) {
        return res.status(consts.HTTP_BAD_REQUEST).json({ status: consts.HTTP_BAD_REQUEST, message: UNREPRESENTABLE_MESSAGE });
      }
      if (res.entries_err.status === 400) {
        return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST, res.entries_err.message);
      }
      return res.sendJSONStatus(res, consts.HTTP_INTERNAL_ERROR, 'Mongo Error', res.entries_err);
    }
    
    // One slot per sent entry. An entry refused in its slot (a duplicate
    // _id, BF-220) leaves the others stored: 200 with a Warning. Also 200
    // when every entry was refused: such an entry can never be stored, so a
    // client that sends again on a 4xx or 5xx would send it forever
    // (maintainer, 2026-10-30). Treatments refused by WRITE_VALIDATION keep
    // their 400 (lib/api/treatments).
    // ID-BATCH (R1): a stored batch's reply, built by index in insert_entries
    // (lib/api/shared/batch-reply.js); its slots are res.entries, after
    // obscure_device.
    var reply = res.entries_reply;
    if (reply) {
      var optIn = Boolean(reply.items);
      return batchReply.send(res, Object.assign({}, reply, { slots: res.entries
        , body: optIn ? { items: reply.items, documents: res.entries } : res.entries }), { optIn: optIn });
    }

    var refused = res.entries_refused || 0;
    if (refused > 0) {
      var sent = (res.entries || []).length;
      res.set('Warning', '299 - "' + refused + ' of ' + sent
        + ' entries refused; see the refused member of each"');
    }

    // Always return JSON array for POST requests
    res.json(res.entries || []);
  }

  /**
   * @method insert_entries
   * middleware to process "uploads" of sgv data
   * This inspects the http requests's incoming payload.  This normalizes the
   * materialized payload and passes one ordered batch to the storage layer.
   */
  // middleware to process "uploads" of sgv data
  function insert_entries (req, res, next) {
    var normalized = writePayload.normalize(req.body);
    if (normalized.error === 'size') {
      return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST,
        'Too many entries', 'Maximum records per request: ' + writePayload.MAX_BATCH_ITEMS);
    }
    if (normalized.error) {
      return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST,
        'Invalid entries payload', 'Expected an object or array of objects');
    }

    var incoming = normalized.documents;

    // Preserve the historical no-op response for a single object without a
    // date. Arrays continue through the entry pipeline unchanged.
    if (!Array.isArray(req.body)
      && !Object.prototype.hasOwnProperty.call(req.body, 'date')) {
      incoming = [];
    }

    // Preview does not reach a storage adapter, so retain its sanitized echo.
    // Persistent writes are purified at the final storage boundary.
    if (!req.persist_entries) {
      incoming.forEach(function (entry) {
        ctx.purifier.purifyObject(entry);
      });
    }

    /**
     * @function done
     * Final callback store results on `res.entries`, after all I/O is done.
     * store results and move to the next middleware
     */
    function done (err, result) {
      // assign payload
      res.entries = result;
      res.entries_err = err;
      // Counted here: obscure_device may copy the slots before the reply.
      res.entries_refused = (result || []).filter(writeValidation.isRefusal).length;
      return next();
    }

    // ID-BATCH (R1): one slot per submitted entry, built by index from the
    // refusals made here and the storage's answer for the entries written.
    function stored (batch, optIn) {
      return function built (err, result) {
        if (err) return done(err, result);
        var reply = batchReply.build(batch, result || [], { optIn: optIn, noun: 'entries' });
        res.entries_reply = reply;
        return done(null, reply.slots);
      };
    }

    // readArray previously deferred delivery to the next tick. Keep that
    // callback boundary while avoiding two streams and a duplicate array.
    // The opt-in to per-item results (Nightscout-Write-Results: items, or
    // ?results=items), for a stored batch.
    var wanted = req.persist_entries ? batchReply.requested(req) : null;
    if (wanted && wanted.error) return batchReply.sendRequestError(res, wanted);
    var optIn = Boolean(wanted && wanted.optIn);

    process.nextTick(function () {
      if (!req.persist_entries) return done(null, incoming);
      var batch = batchReply.plan(incoming, { env: env, optIn: optIn, noun: 'entries' });
      if (batch.accepted.length === 0 && batch.n > 0) return stored(batch, optIn)(null, []);
      entries.create(batch.accepted, stored(batch, optIn));
    });
  }

  /**
   * @function prepReqModel
   * @param {Request} req The request to inspect
   * @param {String} model The name of the model to use if not found.
   * Sets `req.query.find.type` to your chosen model.
   */
  function prepReqModel (req, model) {
    var type = model || 'sgv';
    if (!req.query.find) {

      req.query.find = {
        type: type
      };
    } else {
      req.query.find.type = type;
    }
  }

  /**
   * @param model
   * Prepare model based on explicit choice in route/path parameter.
   */
  api.param('model', function(req, res, next, model) {
    prepReqModel(req, model);
    next();
  });

  /**
   * @module get#/entries/current
   * @route
   * Get last entry.
   * @response /definitions/Entries
   */
  api.get('/entries/current', function(req, res, next) {
    //assume sgv
    req.params.model = 'sgv';
    entries.list({
      count: 1
    }, function(err, records) {
      res.entries = records;
      res.entries_err = err;
      return next();
    });
  }, wares.obscure_device, format_entries);

  /**
   * @module get#/entries/:spec
   * @route
   * Fetch one entry by id
   * @response /definitions/Entries
   * @param String spec :spec is either the id of a record or model name to
   * search.  If it is an id, only the record with that id will be in the
   * response.  If the string is a model name, like `sgv`, `mbg`, et al, the
   * usual query logic is performed biased towards that model type.
   * Useful for filtering by type.
   */
  api.get('/entries/:spec', function(req, res, next) {
    if (isId(req.params.spec)) {
      entries.getEntry(req.params.spec, function(err, entry) {
        if (err) {
          // The read goes through the storage interface, which refuses a
          // filter it cannot carry as the v1 allowlist refuses one: a 400.
          if (sendQueryValidationError(res, err)) return;
          return next(err);
        }
        // An id that names no entry is a read that matched nothing: answer
        // 200 with [], as every other v1 read does. A storage fault took the
        // next(err) path above and still answers 500.
        res.entries = entry ? [entry] : [];
        req.query.find = req.query.find || {};
        if (entry) {
          req.query.find.type = entry.type;
        }
        next();
      });
    } else {
      req.params.model = req.params.spec;
      prepReqModel(req, req.params.model);
      query_models(req, res, next);
    }
  }, wares.obscure_device, format_entries);

  /**
   * @module get#/entries
   * @route
   * @response /definitions/Entries
   * Use the `find` parameter to generate mongo queries.
   * Default is `count=10`, for only 10 latest entries, reverse sorted by
   * `find[date]`.
   *
   */
  api.get('/entries', ifModifiedSinceCTX, query_models, wares.obscure_device, format_entries);

  /**
   * @function echo_query
   * Output the generated query object itself, instead of the query results.
   * Useful for understanding how REST api parameters translate into mongodb
   * queries.
   */
  function echo_query (req, res) {
    var query = req.query;
    // make a depth-wise copy of the original raw input
    var input = JSON.parse(JSON.stringify(query));

    // If "?count=" is present, use that number to decided how many to return.
    if (!query.count) {
      query.count = consts.ENTRIES_DEFAULT_COUNT;
    }
    // bias towards entries, but allow expressing preference of storage layer
    var storage = req.params.echo || 'entries';
    var model = Object.prototype.hasOwnProperty.call(ctx, storage) ? ctx[storage] : null;
    if (!model || typeof model.query_for !== 'function') {
      return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST, 'Invalid storage', 'No storage named ' + storage);
    }

    // send payload with information about query itself
    var built;
    try {
      built = model.query_for(query);
    } catch (err) {
      if (sendQueryValidationError(res, err)) return;
      throw err;
    }
    res.json({
      query: built
      , input: input
      , params: req.params
      , storage: storage
    });
  }

  /**
   * @function query_models
   * Perform the standard query logic, translating API parameters into mongo
   * db queries in a fairly regimented manner.
   * This middleware executes the query, assigning the payload to results on
   * `res.entries`.
   * If the query can be served from data in the runtime ddata, use the cached
   * data and don't query the database.
   */
  function query_models (req, res, next) {
    var query = req.query;
    var storage = req.storage || ctx.entries;

    // If "?count=" is present, use that number to decided how many to return.
    if (!query.count) {
      query.count = consts.ENTRIES_DEFAULT_COUNT;
    }

    // Check if we can process the query using in-memory data only
    let inMemoryPossible = storage === ctx.entries;
    let typeQuery;

    if (query.find) {
      Object.keys(query.find).forEach(function(key) {
        if (key == 'type') {
          typeQuery = query.find[key]["$eq"];
          if (!typeQuery) typeQuery = query.find.type;
        } else {
          inMemoryPossible = false;
        }
      });
    }
    let inMemoryCollection;

    // Queries that require storage must skip cache access entirely.
    if (!inMemoryPossible) {
      inMemoryCollection = [];
    } else if (typeQuery) {
      inMemoryCollection = ctx.cache.entries.filter(function checkType (object) {
        if (typeQuery == 'sgv') return 'sgv' in object;
        if (typeQuery == 'mbg') return 'mbg' in object;
        if (typeQuery == 'cal') return object.type === 'cal';
        return false;
      });
    } else {
      inMemoryCollection = ctx.cache.getDataRef('entries');
    }

    if (inMemoryPossible && query.count <= inMemoryCollection.length) {
      res.entries = JSON.parse(JSON.stringify(inMemoryCollection.slice(0, query.count)));

      for (let i = 0; i < res.entries.length; i++) {
        let e = res.entries[i];
        e.mills = e.mills || e.date;
      }

      res.entries_err = null;
      return next();
    }

    // If we get this far, query the database
    // perform the query
    storage.list(query, function payload (err, entries) {
      // assign payload
      res.entries = entries;
      res.entries_err = err;
      return next();
    });
  }

  function count_records (req, res, next) {
    var query = req.query;
    // Count exposes filters for the selected storage, not an arbitrary
    // aggregation pipeline that can read other collections. A `pipeline`
    // parameter is refused by lib/server/aggregate.js (BF-70) before any
    // database call, and answered as a 400 below.
    var storage = req.storage || ctx.entries;
    storage.aggregate(query, function payload (err, entries) {
      // assign payload
      res.entries = entries;
      res.entries_err = err;
      // format_results never runs on the error path here, so the refused-query
      // 400 has to be answered before next(err) hands off to express.
      if (sendQueryValidationError(res, err)) return;
      return next(err);
    });
  }

  function format_results (req, res, next) {
    res.json(res.entries);
    next();
  }

  /**
   * @function delete_records
   * Delete entries.  The query logic works the same way as find/list.  This
   * endpoint uses same search logic to remove records from the database.
   */
  function delete_records (req, res, next) {
    // bias towards model, but allow expressing a preference
    if (!req.model) {
      req.model = ctx.entries;
    }
    var query = req.query;
    if (!query.count) {
      query.count = consts.ENTRIES_DEFAULT_COUNT;
    }
    // remove using the query
    req.model.remove(query, function(err, stat) {
      if (err) {
        if (writeIntent.isReadOnlyRecord(err)) return res.sendJSONStatus(res, err.status, err.message);
        if (sendQueryValidationError(res, err)) return;
        return next(err);
      }
      // yield some information about success of operation
      res.json(normalizeDeleteStatus(stat));
      return next();
    }, { byId: req.deleteById });
  }

  /**
   * @param spec
   * Middleware that prepares the :spec parameter in the routed path.
   */
  api.param('spec', function(req, res, next, spec) {
    if (isId(spec)) {
      prepReqModel(req, req.params.model);
      req.query = {
        find: {
          _id: req.params.spec
        }
      };
    } else {
      prepReqModel(req, req.params.model);
    }
    next();
  });

  /**
   * @param echo
   * The echo parameter in the path routing parameters allows the echo
   * endpoints to customize the storage layer.
   */
  api.param('echo', function(req, res, next, echo) {
    console.log('echo', echo);
    if (!echo) {
      req.params.echo = 'entries';
    }
    next();
  });

  /**
   * @module get#/echo/:echo/:model/:spec
   * @routed
   * Echo information about model/spec queries.
   * Useful in understanding how REST API prepares queries against mongo.
   */
  api.get('/echo/:echo{/:model}{/:spec}', echo_query);

  /**
        * Prepare regexp patterns based on `prefix`, and `regex` parameters.
        * Translates `/:prefix/:regex` strings into fancy mongo queries.
        * @method prep_patterns
        * @params String prefix
        * @params String regex
        * This performs bash style brace/glob pattern expansion in order to generate flexible series of regex patterns.
        * Very useful in querying across days, but constrained hours of time.
        * Consider the following examples:
  ```
  curl -s -g 'http://localhost:1337/api/v1/times/2015-04/T{13..18}:{00..15}'.json'?find[sgv][$gte]=120' | json -a dateString sgv
  curl -s -g 'http://localhost:1337/api/v1/times/20{14..15}-04/T{13..18}:{00..15}'.json'?find[sgv][$gte]=120' | json -a dateString sgv
  curl -s -g 'http://localhost:1337/api/v1/times/20{14..15}/T{13..18}:{00..15}'.json'?find[sgv][$gte]=120' | json -a dateString sgv

  ```
        */
  function prep_patterns (req, res, next) {
    // initialize empty pattern list.
    var pattern = [];
    var source = req.params.prefix || '.*';
    if (nesting_depth(source) > MAX_BRACE_DEPTH) {
      return refuse_nesting(res);
    }
    if (count_patterns(source) > MAX_BRACE_PATTERNS) {
      return refuse_patterns(res);
    }
    // initialize a basic prefix
    // also perform bash brace/glob-style expansion
    var prefix = expand(source);

    // if expansion leads to more than one prefix
    if (prefix.length > 1) {
      // pre-pend the prefix to the pattern list and wait to expand it as
      // part of the full pattern
      pattern.push('^' + req.params.prefix);
    }
    // append any regex parameters
    if (req.params.regex) {
      // prepend "match any" rule to their rule
      pattern.push('.*' + req.params.regex);
    }
    // create a single pattern with all inputs considered
    // expand the pattern using bash/glob style brace expansion to generate
    // an array of patterns.

    source = pattern.join('');
    if (nesting_depth(source) > MAX_BRACE_DEPTH) {
      return refuse_nesting(res);
    }
    if (count_patterns(source) > MAX_BRACE_PATTERNS) {
      return refuse_patterns(res);
    }
    pattern = expand(source);
    if (pattern.length == 0) pattern = [''];

    /**
     * Factory function to customize creation of RegExp patterns.
     * @method iter_regex
     * @param String prefix Default null
     * @param String suffix Default null
     * @returns function(pat) which turns the given pattern into a new
     * RegExp with the prefix and suffix prepended, and appended,
     * respectively.
     */
    function iter_regex (prefix, suffix) {
      /**
       * @function make
       * @returns RegExp Make a RegExp with configured prefix and suffix
       */
      function make (pat) {
        // concat the prefix, pattern, and suffix.
        pat = (prefix ? prefix : '') + pat + (suffix ? suffix : '');
        // Built here from the path: the length limit applies, the
        // backtracking heuristic for caller-written patterns does not.
        safeRegex.validateGenerated(pat);
        // return RegExp.
        return new RegExp(pat);
      }
      // return functor
      return make;
    }

    // save pattern for other middlewares, eg echo, query, etc.
    req.pattern = pattern;
    var matches, single;
    try {
      matches = pattern.map(iter_regex());
      // If there is a single prefix pattern, mongo can optimize this against
      // an indexed field
      single = prefix.length === 1 ? prefix.map(iter_regex('^')).pop() : null;
    } catch (err) {
      // A pattern the regular-expression guard refuses is the caller's error;
      // anything else keeps going to the error handler, as before.
      if (sendQueryValidationError(res, err)) return;
      throw err;
    }
    // Build a new predicate. A supplied operator object keeps its other
    // constraints. Only a new field gets the indexed single-prefix hint.
    const field = req.patternField;
    const find = req.query.find ?? {};
    if (typeof find !== 'object' || Array.isArray(find)) {
      return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST, 'Expected a find object');
    }
    const existing = Object.hasOwn(find, field);
    const operators = existing ? find[field] : {};
    if (!operators || typeof operators !== 'object' || Array.isArray(operators)) {
      return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST, 'Expected a field operator object');
    }
    const predicate = { ...operators, $in: matches };
    if (!existing && single) predicate.$regex = single;
    req.query.find = { ...find, [field]: predicate };
    // Also assist in querying for the requested type.
    if (req.params.type) {
      req.query.find.type = req.params.type;
    }
    next();
  }

  /**
   * @function count_patterns
   * @returns Number At least as many patterns as `expand(input)` returns,
   * worked out from the brace groups `braces.parse` finds rather than by
   * expanding them.  Each group contributes its number of alternatives and
   * groups multiply, which is exact unless a list contains another group;
   * there the inner group counts as if every alternative carried it.
   * Counting stops once it passes MAX_BRACE_PATTERNS.
   */
  function count_patterns (input) {
    function walk (node) {
      // Text, and groups braces leaves as written, are one alternative.
      if (!node.nodes || node.invalid || node.dollar || node.value) {
        return 1;
      }
      if (node.type === 'brace' && node.ranges > 0) {
        // A range ignores anything nested in it.  braces unescapes text
        // when parsing, so every character is escaped again to expand the
        // same range (at most its rangeLimit) on its own.
        var ends = node.nodes.filter(function (child) {
          return child.type === 'text';
        }).slice(0, 3).map(function (child) {
          return child.value.replace(/[\s\S]/g, '\\$&');
        });
        return Math.max(1, expand('{' + ends.join('..') + '}').length);
      }
      var total = node.type === 'brace' ? node.commas + 1 : 1;
      for (var i = 0; i < node.nodes.length && total <= MAX_BRACE_PATTERNS; i++) {
        total *= walk(node.nodes[i]);
      }
      return total;
    }

    return walk(braces.parse(input));
  }

  /**
   * @function nesting_depth
   * @returns Number The deepest nesting of brace groups and parentheses in
   * `input`, read from the text in one pass, without building a tree.  It
   * reads the text as braces.parse does: a backslash escapes the character
   * after it, a bracket expression and a quoted string are text, and a `}`
   * or `)` closes only a group of its own kind (otherwise it is text).
   */
  function nesting_depth (input) {
    var open = [];
    var deepest = 0;
    for (var i = 0; i < input.length; i++) {
      var ch = input[i];
      if (ch === '\\') {
        i++;
      } else if (ch === '[') {
        var brackets = 1;
        while (brackets > 0 && ++i < input.length) {
          if (input[i] === '\\') i++;
          else if (input[i] === '[') brackets++;
          else if (input[i] === ']') brackets--;
        }
      } else if (ch === '"' || ch === "'" || ch === '`') {
        while (++i < input.length && input[i] !== ch) {
          if (input[i] === '\\') i++;
        }
      } else if (ch === '{' || ch === '(') {
        open.push(ch);
        if (open.length > deepest) deepest = open.length;
      } else if ((ch === '}' && open[open.length - 1] === '{') ||
        (ch === ')' && open[open.length - 1] === '(')) {
        open.pop();
      }
    }
    return deepest;
  }

  function refuse_nesting (res) {
    return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST, 'Pattern too deeply nested',
      'A brace pattern may nest at most ' + MAX_BRACE_DEPTH + ' levels deep');
  }

  function refuse_patterns (res) {
    return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST, 'Pattern too broad',
      'A brace pattern may expand to at most ' + MAX_BRACE_PATTERNS + ' patterns');
  }

  /**
   * @method prep_pattern_field
   * Ensure that `req.patternField` is set to assist other middleware in
   * deciding which field to generate queries against.
   * Default is `dateString`, because that's the iso8601 field for sgv
   * entries.
   */
  function prep_pattern_field (req, res, next) {
    const field = req.params.field || 'dateString';
    if (field.split('.').some(part => !part || part === '__proto__' || part === 'constructor' || part === 'prototype')) {
      return res.sendJSONStatus(res, consts.HTTP_BAD_REQUEST, 'Invalid slice field');
    }
    req.patternField = field;
    next();
  }

  /**
   * @method prep_storage
   * Prep storage layer for other middleware by setting `req.storage`.
   * Some routed paths have a `storage` parameter available, when this is
   * set, `req.storage will be set to that value.  The default otherwise is
   * the entries storage layer, because that's where sgv records are stored
   * by default.
   */  function prep_storage (req, res, next) {
    if (req.params.storage && ['entries', 'treatments', 'devicestatus'].includes(req.params.storage)) {
      req.storage = ctx[req.params.storage];
      if (req.params.storage !== 'entries') {
        return ctx.authorization.isPermitted('api:' + req.params.storage + ':read')(req, res, next);
      }
    } else {
      req.storage = ctx.entries;
    }
    next();
  }

  /**
   * @module get#/times/echo/:prefix/:regex
   * Echo interface for the regex pattern generator.
   * @routed
   * Useful for understanding how the `/:prefix/:regex` route generates
   * mongodb queries.
   */
  api.get('/times/echo{/:prefix}{/:regex}', prep_storage, prep_pattern_field, prep_patterns, prep_patterns, function(req, res) {
    res.json({
      req: {
        params: req.params
        , query: req.query
      }
      , pattern: req.pattern
    });
  });

  /**
        * @module get#/times/:prefix/:regex
        * Allows searching for modal times of day across days and months.
  ```
  /api/v1/times/2015-04/T{13..18}:{00..15}'.json'?find[sgv][$gte]=120
  /api/v1/times/20{14..15}-04/T{13..18}:{00..15}'.json'?find[sgv][$gte]=120
  /api/v1/times/20{14..15}/T{13..18}:{00..15}'.json'?find[sgv][$gte]=120
  ```
        * @routed
        * @response 200 /definitions/Entries
        */
  api.get('/times{/:prefix}{/:regex}', prep_storage, prep_pattern_field, prep_patterns, prep_patterns, query_models, wares.obscure_device, format_entries);

  api.get('/count/:storage/where', prep_storage, count_records, format_results);

  /**
        * @module get#/slice/:storage/:field/:type/:prefix/:regex
        * @routed
        * @response 200 /definitions/Entries
        * Allows searching for modal times of day across days and months.
        * Also allows specifying field to perform regexp on, the storage layer to
        * use, as well as which type of model to look for.
  ```
  /api/v1/slice/entries/dateString/mbg/2015.json
  ```
        */
  api.get('/slice/:storage/:field{/:type}{/:prefix}{/:regex}', prep_storage, prep_pattern_field, prep_patterns, query_models, wares.obscure_device, format_entries);

  /**
   * @module post#/entries/preview
   * Allow previewing your post content, just echos everything you
   * posted back out.
   * Similar to the echo api, useful to lint/debug upload problems.
   */
  api.post('/entries/preview', ctx.authorization.isPermitted('api:entries:create'), function(req, res, next) {
    // setting this flag tells insert_entries to not actually store the results
    req.persist_entries = false;
    next();
  }, insert_entries, wares.obscure_device, format_post_response);

  // Protect endpoints with authenticated api.
  if (app.enabled('api')) {
    // Create and store new sgv entries
    /**
     * @module post#/entries
     * Allow posting content to store.
     * Stores incoming payload that follows basic rules about having a
     * `type` field in `entries` storage layer.
     */
    api.post('/entries/', ctx.authorization.isPermitted('api:entries:create'), function(req, res, next) {
      // setting this flag tells insert_entries to store the results
      req.persist_entries = true;
      next();
    }, insert_entries, wares.obscure_device, format_post_response);

    /**
     * @module delete#/entries/:spec
     * @route
     * Delete entries.  The query logic works the same way as find/list.  This
     * endpoint uses same search logic to remove records from the database.
     */
    api.delete('/entries/:spec', ctx.authorization.isPermitted('api:entries:delete'), function(req, res, next) {
      // if ID, prepare to query for one record
      if (isId(req.params.spec)) {
        prepReqModel(req, req.params.model);
        req.query = {
          find: {
            _id: req.params.spec
          }
        };
        req.deleteById = true;
      } else {
        req.params.model = req.params.spec;
        prepReqModel(req, req.params.model);
        if (req.query.find.type === '*') {
          delete req.query.find.type;
        }
      }
      next();
    }, delete_records);

    // delete record that match query
    api.delete('/entries/', ctx.authorization.isPermitted('api:entries:delete'), delete_records);
  }

  return api;
}

// expose module
module.exports = configure;
