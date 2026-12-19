'use strict';

const assertNoQueryJavascript = require('../storage/assert-no-query-javascript');
const assertAllowedQueryOperators = require('./query-operator-allowlist');

const queryLeaves = require('../utils/query-leaves');
const coercion = require('./query-coercion');
const ObjectID = require('mongodb').ObjectId;
const moment = require('moment');
const idForms = require('./object-id-forms');
const safeRegex = require('./safe-regex');
const OBJECT_ID_HEX_RE = idForms.OBJECT_ID_HEX_RE;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TWO_DAYS = 172800000;
/**
 * @module query utilities
 * Assist in translating objects from query-string representation into
 * mongo-style queries by performing type translation.
 */

/**
  * Options for query.
  * Interpret and return the options to use for building our query.
  *
  * @returns {Object} Options for create, below.
```
  * { deltaAgo: <ms> // ms ago to constrain queries missing any query body
    , dateField: "date" // name of field to ensure there is a valid query body
    , walker: <walker-spec> // a mapping of names to types
    , collection: "treatments" // schema name, to type fields from the schema
    }
```
  *
  * `collection` is the preferred way to get type conversion: the field types
  * come from that collection's schema, so every declared field is converted
  * and none is converted to the wrong type. `walker` remains for conversions
  * that are not type claims -- treatments turns `notes` into a regular
  * expression as a search affordance -- and an entry in `walker` wins over the
  * schema for the same field.
  */
function default_options (opts) {
  opts = opts || { };
  if (opts) {
    var keys = [null].concat(Object.keys(opts));

    // default at least TWO_DAYS of data
    // TODO: discuss/consensus on right value/ENV?
    if (keys.indexOf('deltaAgo') < 1) {
      opts.deltaAgo = ( TWO_DAYS * 2 );
    }

    // A storage module that sets no `walker` has always had `date` and `sgv`
    // read as numbers. Without a named collection that is still the whole
    // default. With one, the schema's type wins for each of the two fields it
    // declares, and the numeric reading is kept for the ones it does not: the
    // activity schema declares neither and devicestatus declares only `date`,
    // and 15.0.8 matched numeric `date` and `sgv` filters on both (BF-106).
    // No schema declares either field as a string. A module that wants
    // neither conversion says so with `walker: {}`, as profile does.
    if (keys.indexOf('walker') < 1) {
      opts.walker = opts.collection
        ? legacyNumericDefaults(opts.collection)
        : { date: parseInt, sgv: parseInt };
    }

    // The default field to constrain is called 'date' for entries module.
    // Allow other models/backends to use other fields names.
    opts.dateField = opts.dateField || 'date';
  }
  return opts;
}

/**
  * The default walker's `date` and `sgv` for a collection with a schema: each
  * field the schema gives no type is read as a number, without truncating a
  * fractional bound (the same reading the schema gives a number field).
  *
  * @param {string} collection Collection name, eg 'activity'.
  * @returns {Object} A walker spec, possibly empty.
  */
function legacyNumericDefaults (collection) {
  var spec = { };
  ['date', 'sgv'].forEach(function each (field) {
    if (!coercion.coercerFor(collection, field)) {
      spec[field] = coercion.toNumber;
    }
  });
  return spec;
}

/**
  * Rewrite one date operand to an ISO UTC string. Numbers, and text that reads
  * as a number, are left as they are.
  */
function normalizeDate (value) {
  if (!isNaN(value)) {
    return value;
  }

  // Repair an unescaped positive UTC offset without changing the date/time separator.
  var dateString = value.replace(/([T ]\d[\d:.,]*) (\d{2}:\d{2}|\d{4}|\d{2})$/, '$1+$2');

  const validDate = moment(dateString).isValid();

  if (!validDate) {
    console.error('API request using an invalid date:', dateString);
    throw new Error('Cannot parse ' + dateString + ' as a valid ISO-8601 date');
  }

  return moment.parseZone(dateString).toISOString();
}

/**
  * Enforce rule that says that the query must express some constraint on the
  * configured `dateField` or against the field named `dateString`.  If the
  * configured option `useEpoch` is set, the naive JS epoch is used, otherwise
  * ISO 8601 is used.  The rule ensures that records must have a date field
  * with a date and time greater than or equal to the configured `deltaAgo`
  * option, (`opts.deltaAgo`).
  */
function enforceDateFilter (query, opts) {
  var dateValue = query[opts.dateField];

  // A plain value with no operator (find[created_at]=<date>) means equality:
  // read it as the $eq form, so it gets the same date rewriting (BF-224).
  if (typeof dateValue === 'string' && dateValue) {
    dateValue = query[opts.dateField] = { $eq: dateValue };
  }

  // rewrite dates to ISO UTC strings so queries work as expected
  if (dateValue) {
    Object.keys(dateValue).forEach(function(key) {
      var operand = dateValue[key];
      // A list ($in, $nin) holds one date per element; each is rewritten on its own.
      dateValue[key] = Array.isArray(operand) ? operand.map(normalizeDate) : normalizeDate(operand);
    });
  }

  if (!dateValue && !query.dateString && true !== opts.noDateFilter) {
    var minDate = Date.now( ) - opts.deltaAgo;
    query[opts.dateField] = {
      $gte: opts.useEpoch ? minDate : new Date(minDate).toISOString()
    };
  }
}

/**
  * Helper to set ObjectID type for `_id` queries.
  * Forces anything named `_id` to be the `ObjectID` type.
  * When opts.uuidHandling is true, UUID _id values search by identifier field.
  */
function updateIdQuery (query, opts) {
  if (!Object.prototype.hasOwnProperty.call(query, '_id')) {
    return;
  }

  if (typeof query._id === 'string') {
    var result = normalizeIdValue(query._id, opts);
    if (result.searchByIdentifier) {
      // UUID detected with uuidHandling enabled
      // Use $or to match both new docs (identifier field) and legacy docs (UUID in _id)
      query.$or = [{ identifier: result.value }, { _id: result.value }];
      delete query._id;
    } else {
      query._id = result.value;
    }
    return;
  }

  if (query._id && typeof query._id === 'object') {
    // A list names each 24-hex id in both forms, so a record stored with the
    // string form is in (or out of) the list as the ObjectId form is.
    ['$in', '$nin'].forEach(function (op) {
      if (Array.isArray(query._id[op])) {
        query._id[op] = [].concat.apply([], query._id[op].map(function (x) {
          return idForms.isHexId(x) ? idForms.idForms(x) : [normalizeIdValue(x, opts).value];
        }));
      }
    });
    // The other operators normalize ObjectIds without rewriting UUID searches;
    // the $in/$nin lists built above are left as they are.
    Object.keys(query._id).forEach(function (op) {
      if ((op === '$in' || op === '$nin') && Array.isArray(query._id[op])) { return; }
      query._id[op] = queryLeaves(query._id[op], value => normalizeIdValue(value, opts).value);
    });
  }
}

/**
 * Normalize an _id value for MongoDB queries.
 * @param {string} value - The _id value to normalize
 * @param {Object} opts - Options including uuidHandling flag
 * @returns {Object} { value: normalized, searchByIdentifier: boolean }
 */
function normalizeIdValue (value, opts) {
  if (typeof value === 'string' && OBJECT_ID_HEX_RE.test(value)) {
    return { value: new ObjectID(value), searchByIdentifier: false };
  }

  // Check if it's a UUID and uuidHandling is enabled
  if (typeof value === 'string' && UUID_RE.test(value) && opts && opts.uuidHandling) {
    return { value: value, searchByIdentifier: true };
  }

  // Unknown format - return as-is (will likely return 0 results)
  return { value: value, searchByIdentifier: false };
}

/**
  * @param QueryParams params Object returned by qs.parse or https://github.com/hapijs/qs
  * @param BuilderOpts opts Options for how to translate types.
  * 
  * Allows performing logic described by a model's attributes.
  * Specifically, we try to ensure that all queries have some kind of query
  * body to filter the rows mongodb will spool.  The defaults, such as name and
  * representation of a date field can be configured via the `opts` passed in.
  *
  * @returns Object An object which can be passed to `mongodb.find( )`
  */
/**
  * Operators whose operand is a yes/no question rather than a value drawn from
  * the field's own domain.
  *
  * Every operand in a query string arrives as text, so `find[x][$exists]=false`
  * reaches MongoDB as the STRING "false". MongoDB reads that as **true**: its
  * truthiness for a string is "any string, including the empty one", so the
  * request is answered with exactly the documents it asked to exclude, under
  * HTTP 200. Nothing warns the caller.
  *
  * Measured on mongod 3.6.8 and 7.0.43, identical on both, over the two
  * documents `[{_id: 1, sgv: 100}, {_id: 2}]`:
  *
  * ```
  *   {$exists: false}  -> [2]      {$exists: "false"} -> [1]
  *   {$exists: 0}      -> [2]      {$exists: "0"}     -> [1]
  *   {$exists: null}   -> [2]      {$exists: ""}      -> [1]
  * ```
  *
  * This is wrong on EVERY field, not only the ones with a declared type: a
  * field the type table does not name is never walked at all, so its operand
  * arrives as the raw string either way.
  */
const BOOLEAN_OPERANDS = { $exists: true };

/**
  * Read the four unambiguous spellings of a yes/no operand and leave every
  * other value exactly as it arrived.
  *
  * The empty string is deliberately NOT read as false. `?find[sgv][$exists]`
  * with no value is as easily "yes, I want this flag" as "no, I do not" -- and
  * it is reachable, because a valueless parameter parses to `''`. Guessing
  * would silently invert somebody's query, which is the defect this function
  * exists to remove, not a licence to commit it in the other direction.
  * Anything else unrecognised is passed through for the same reason.
  *
  * @param {*} value The operand as it arrived.
  * @returns {*} A boolean for a recognised spelling, otherwise `value`.
  */
function readBooleanOperand (value) {
  if (typeof value !== 'string') { return value; }
  var lowered = value.toLowerCase();
  if (lowered === 'true' || lowered === '1') { return true; }
  if (lowered === 'false' || lowered === '0') { return false; }
  return value;
}

/**
  * Apply the operand readers to a finished query, wherever the operator
  * appears.
  *
  * This runs over the built query rather than inside the per-field walker on
  * purpose. The walker only visits fields that have a declared type, so a fix
  * placed there would close this for a typed `sgv` and leave it open for every
  * field the schema does not name -- which is most of them. Keying on the
  * operator also means `{$not: {$exists: "false"}}` is handled at whatever
  * depth it occurs.
  *
  * @param {Object} query The query object, modified in place.
  * @returns {Object} The same query.
  */
function normalizeOperands (query) {
  queryLeaves(query, function each (x, path) {
    var key = path[path.length - 1];
    return (typeof key === 'string' && BOOLEAN_OPERANDS[key]) ? readBooleanOperand(x) : x;
  });
  return query;
}

function create (params, opts) {
  // Runs on the caller's literal `find`, before any of the rewriting below, so
  // the operator named in the error is one the caller actually typed rather
  // than the $gte enforceDateFilter() adds or the $or updateIdQuery() mints.
  assertNoQueryJavascript(params && params.find);
  // The JavaScript guard goes first because 'server-side JavaScript' says more
  // than 'unsupported operator' about why $where is refused. The allowlist then
  // refuses every other operator outside the supported set.
  assertAllowedQueryOperators(params && params.find);
  // setup default options for what/how to do things
  opts = default_options(opts);
  // Build the iterator, pass it our initial params to et the results.
  var finder = walker(schemaWalker(params, opts))(params);
  // Get the final query to pass to mongodb.
  var query = finder && finder.find ? finder.find : { };

  // Ensure some kind of sane date constraint tied to an index is expressed in the query.
  // unless an ID is provided, in which case assume the user knows what they are doing.
  if (! query._id ) {
    enforceDateFilter(query, opts);
  }

  // Help queries for _id (pass opts for UUID handling)
  updateIdQuery(query, opts);

  // Read yes/no operands that arrived as text. See normalizeOperands.
  normalizeOperands(query);

  safeRegex.validateQuery(query);

  //console.info('query:', query);
  // Ready for mongodb.find( ) and friends.
  return query;
}

/**
  * Combine the caller's explicit `walker` with the types declared for
  * `opts.collection`, for the fields this query actually mentions.
  *
  * Only the query's own fields are looked up, so a collection with hundreds of
  * declared fields costs no more than the handful being filtered on. An
  * explicit `walker` entry is left alone: those express intent the schema does
  * not carry, such as treating `notes` as a regular expression.
  *
  * @param Object params QueryString object.
  * @param BuilderOpts opts Options, possibly naming a `collection`.
  * @returns Object A walker spec.
  */
function schemaWalker (params, opts) {
  var spec = opts.walker || { };
  var find = params && params.find;

  if (!opts.collection || !find || typeof find !== 'object') {
    return spec;
  }

  var combined = null;
  Object.keys(find).forEach(function each (field) {
    if (Object.prototype.hasOwnProperty.call(spec, field)) {
      return;
    }
    var typer = coercion.coercerFor(opts.collection, field);
    if (!typer) {
      return;
    }
    if (!combined) {
      combined = Object.assign({ }, spec);
    }
    combined[field] = typer;
  });

  return combined || spec;
}

/**
  * Configure a single iterator given a specification of named mapped to types.
  * @params Object spec A simple mapping of field names to function to create that type.
  *
  * Example spec: { sgv: parseInt }
  * @returns function Function will translate types expressed in query.
  */
function walker (spec) {
  // empty queue
  var fns = [ ];

  // for each key/value pair in the spec
  var keys = Object.keys(spec);
  keys.forEach(function config (prop) {
    var typer = spec[prop];
    // add function from walk_prop to the queue
    fns.push(walk_prop(prop, typer));
  });

  /**
    * Execute all configured mappings in single step.
    * @param Object obj QueryString object
    * @returns Object for mongodb queries, with fields set to appropriate type
        described by previous mapping.
    */
  function exec (obj) {
    var fn;
    // for each mapping in the queue
    while (fns.length > 0) {
      fn = fns.shift( );
      // do each mapping
      obj = fn(obj);
    }
    return obj;
  }
  // return a function that can execute the configured queue of translations
  return exec;
}

/**
  * Given a name and a type, return a function which will transform any value
  * on a leaf-node into that type.
  * @param String prop Property name to to translate.
  * @param function typer Function to convert to type, eg `parseInt`
  */
function walk_prop (prop, typer) {
  function iter (opts) {
    // This is specifically configured to match the `find` convention in our REST API.
    // Query parameters are the ones attached to the `find` object.
    if (opts && opts.find && opts.find[prop]) {
      if (typeof opts.find[prop] === 'string') {
        //simple string property, no need to traverse
        opts.find[prop] = typer(opts.find[prop]);
      } else {
        // Operators and arrays retain their shape; only leaves are visited.
        //
        // Some operators take an operand that is not one of the field's
        // values: `{$exists: 'true'}` is a yes/no question and
        // `{$regex: '^a'}` is a pattern. Converting those breaks them, so
        // leave them as they arrived.
        queryLeaves(opts.find[prop], function (x, path) {
          if (coercion.isValueLeaf(path)) {
            // Leaf nodes should be converted to this type.
            return typer(x);
          }
          // A non-value operand may still have a type of its own -- $type
          // takes a BSON code. Most have none and are left alone.
          var reader = coercion.operandReaderFor(path);
          return reader ? reader(x) : x;
        });
      }
    }
    // Return opts after modifying in place.
    return opts;
  }
  return iter;
}

function parseRegEx (str) {
  var regtest = /\/(.*)\/(.*)/.exec(str);
  if (regtest) {
    safeRegex.validate(regtest[1], regtest[2]);
    try {
      return new RegExp(regtest[1], regtest[2]);
    } catch {
      throw new safeRegex.UnsafeRegexError('Invalid regular expression or flags');
    }
  }
  return str;
}

function withMaxTimeMS (cursor) {
  return cursor.maxTimeMS(safeRegex.regexTimeMS(true));
}

function withRegexTimeout (cursor, query, userControlled) {
  return safeRegex.withRegexTimeout(cursor, query, userControlled);
}

// attach helpers and utilities to main function for testing
walker.walk_prop = walk_prop;
create.walker = walker;
create.readBooleanOperand = readBooleanOperand;
create.normalizeOperands = normalizeOperands;
create.parseRegEx = parseRegEx;
create.default_options = default_options;
create.schemaWalker = schemaWalker;
create.normalizeIdValue = normalizeIdValue;
create.withMaxTimeMS = withMaxTimeMS;
create.withRegexTimeout = withRegexTimeout;
create.MAX_USER_REGEX_TIME_MS = safeRegex.MAX_USER_REGEX_TIME_MS;
create.MAX_SERVER_REGEX_TIME_MS = safeRegex.MAX_SERVER_REGEX_TIME_MS;
create.hasRegex = safeRegex.hasRegex;

// expose module as single high level function
exports = module.exports = create;
