'use strict';

const tasks = require('../utils/callback-tasks');
const fitTreatmentsToBGCurve = require('./treatmenttocurve');
const constants = require('../constants');
const recordGuard = require('./stored-record-guard');

// A key anywhere in a stored record that would stop it being converted to
// text or a number is ignored (stored-record-guard.js); the rest of the
// record, its clinical fields included, is kept.
// The record to keep is returned: the record itself, or its own copy when
// it or an object inside it refused the change (a level evaluator's shared
// frozen children, BF-296).
function readableRecord(ctx, collection, record) {
    const guard = recordGuard.forContext(ctx);
    return recordGuard.ignoreShadowingKeys(record, field => guard.ignoredField(collection, record, field));
}

// The records of a read, each made readable; one that still throws is left
// out of this load, logged once by collection and _id, and counted in the
// notice.
function admitted(ctx, collection, results) {
    return recordGuard.forContext(ctx).isolate(collection, results, record => readableRecord(ctx, collection, record));
}

// The loader's conversions on one value and every object inside it: an _id
// becomes text and an amount without an absolute gains one. The value has
// been made readable first (readableRecord).
function normalizeTreatments(element) {
    if (Object.prototype.hasOwnProperty.call(element, '_id') && element._id != null) {
        element._id = String(element._id);
    }
    if (Object.prototype.hasOwnProperty.call(element, 'amount') && !Object.prototype.hasOwnProperty.call(element, 'absolute')) {
        element.absolute = Number(element.amount);
    }
    Object.keys(element).forEach(key => {
        const value = element[key];
        if (typeof value === 'object' && value) normalizeTreatments(value);
    });
}

// The lists processTreatments derives from ddata.treatments.
const DERIVED_TREATMENT_LISTS = ['sitechangeTreatments', 'insulinchangeTreatments', 'batteryTreatments',
    'sensorTreatments', 'profileTreatments', 'combobolusTreatments', 'tempbasalTreatments', 'tempTargetTreatments'];

/**
 * What the loader does once every read has answered: per record, the
 * conversions, then the dedupe and sort, the treatment-to-curve fit and
 * processTreatments. A record that throws in any of them is left out of the
 * load (logged once, one admin notice); no record stops the load.
 * @param {Object} ddata
 * @param {Object} env
 * @param {Object} ctx
 */
function completeLoad(ddata, env, ctx) {
    const guard = recordGuard.forContext(ctx);

    // Treatments carrying insulin or carbs before anything is left out.
    const amounts = countAmounts(ddata.treatments);

    // convert all IDs to strings, as these are not used after load
    Object.keys(ddata).forEach(key => {
        const value = ddata[key];
        if (Array.isArray(value)) {
            ddata[key] = guard.isolate(key, value, function normalizeRecord(record) {
                if (typeof record === 'object' && record) {
                    const readable = readableRecord(ctx, key, record);
                    normalizeTreatments(readable);
                    return readable;
                }
            });
        } else if (typeof value === 'object' && value) {
            try {
                const readable = readableRecord(ctx, key, value);
                normalizeTreatments(readable);
                ddata[key] = readable;
            } catch (err) {
                if (recordGuard.isWriteToSharedState(err)) throw err;
                guard.report(key, value, err);
                ddata[key] = {};
            }
        }
    });

    ddata.treatments = [...new Set(ddata.treatments, false, function(item) {
        return item._id;
    })];

    // Per field: an eventType that is not text is read as unknown text; a
    // treatment whose time, insulin or carbs cannot be read is left out.
    ddata.treatments = guard.isolate('treatments', ddata.treatments, function readClinicalFields(record) {
        if (!record || typeof record !== 'object') return;
        if (record.eventType !== undefined && record.eventType !== null && typeof record.eventType !== 'string') {
            if (typeof record.eventType === 'number' || typeof record.eventType === 'boolean') record.eventType = String(record.eventType);
            else delete record.eventType;
            guard.ignoredField('treatments', record, 'eventType');
        }
        const unreadable = recordGuard.unreadableClinicalField(record);
        if (unreadable) throw new recordGuard.StoredRecordError(unreadable);
    });

    //sort treatments so the last is the most recent
    ddata.treatments = ddata.treatments.sort(byMillsThenId);

    fitTreatmentsToBGCurve(ddata, env, ctx, guard);

    try {
        ddata.processTreatments(true);
    } catch {
        // Find the records processTreatments throws on, each on its own, and
        // process the others. Only on this path: a load without such a
        // record pays nothing.
        const makeDdata = require('./ddata');
        ddata.treatments = guard.isolate('treatments', ddata.treatments, function processAlone(record) {
            const alone = makeDdata();
            alone.treatments = [JSON.parse(JSON.stringify(record))];
            alone.processTreatments(true);
        });
        try {
            ddata.processTreatments(true);
        } catch (stillFailing) {
            // Records that throw only together: keep the treatments, derive
            // nothing from them in this load.
            guard.report('treatments', null, stillFailing);
            DERIVED_TREATMENT_LISTS.forEach(function emptyList(name) { ddata[name] = []; });
        }
    }

    // How many treatments carrying insulin or carbs this load left out. The
    // load's admin notice says so while it is not zero (stored-record-guard.js).
    ddata.clinicalRecordsLeftOut = Math.max(0, amounts - countAmounts(ddata.treatments));

    guard.endLoad(ddata.clinicalRecordsLeftOut);
}

function countAmounts(treatments) {
    return Array.isArray(treatments) ? treatments.filter(recordGuard.carriesAmount).length : 0;
}

// Oldest first; records with the same mills in _id order, so the order does
// not depend on which of the parallel queries finished first (BF-205).
function byMillsThenId(a, b) {
    const byMills = a.mills - b.mills;
    if (byMills) return byMills;
    const aId = String(a._id);
    const bId = String(b._id);
    return aId < bId ? -1 : aId > bId ? 1 : 0;
}

function uniqBasedOnMills(a) {
    var seen = {};
    return a.filter(function(item) {
        return Object.prototype.hasOwnProperty.call(seen, item.mills) ? false : (seen[item.mills] = true);
    });
}

const processForRuntime = (obj) => {
    Object.keys(obj).forEach(key => {
        if (typeof obj[key] === 'object' && obj[key]) {
          if (Object.prototype.hasOwnProperty.call(obj[key], '_id') && obj[key]._id != null) {
            obj[key]._id = obj[key]._id.toString();
          }
          if (Object.prototype.hasOwnProperty.call(obj[key], 'created_at') && !Object.prototype.hasOwnProperty.call(obj[key], 'mills')) {
            obj[key].mills = new Date(obj[key].created_at).getTime();
          }
        }
    });
}

// Whether every record of both lists is present with a string _id.
function stringIds(oldData, filtered) {
  if (!Array.isArray(oldData)) return false;
  for (let j = 0; j < filtered.length; j++) {
    if (typeof filtered[j]._id !== 'string') return false;
  }
  for (let i = 0; i < oldData.length; i++) {
    const record = oldData[i];
    if (record === null || typeof record !== 'object' || typeof record._id !== 'string') return false;
  }
  return true;
}

function mergeProcessSort(oldData, newData, ageLimit) {
  processForRuntime(newData);

  var filtered = newData.filter(function hasId(object) {
    const hasId = object._id != null;
    const isFresh = (ageLimit && object.mills >= ageLimit) || (!ageLimit);
    return isFresh && hasId;
  });

  // Merge old and new data, preferring the new objects

  let merged;
  if (oldData && filtered && stringIds(oldData, filtered)) {
    // The loop below in linear time (BF-246). It keeps an old record unless
    // its _id equals (==) the _id of a new record or of an old record already
    // kept: `merged` is `filtered`, so the loop also walks what it pushed.
    // Between two strings == is ===, so a set of the ids seen keeps the same
    // records in the same order. Any other id, or a missing record, takes
    // the loop.
    merged = filtered;
    const seen = new Set();
    for (let j = 0; j < filtered.length; j++) seen.add(filtered[j]._id);
    for (let i = 0; i < oldData.length; i++) {
        const id = oldData[i]._id;
        if (!seen.has(id)) {
            seen.add(id);
            merged.push(oldData[i]);
        }
    }
  } else if (oldData && filtered) {
    merged = filtered; // Start with the new / updated data
    for (let i = 0; i < oldData.length; i++) {
        const oldElement = oldData?.[i];
        let found = false;
        for (let j = 0; j < filtered.length; j++) {
            if (oldElement?._id == filtered[j]._id) {
                found = true;
                break;
            }
        }
        if (!found) merged.push(oldElement); // Merge old object in, if it wasn't found in the new data
    }
  } else {
      merged = filtered;
  }
  return merged.sort(byMillsThenId);

}

// The longest look-back any loader below takes from ddata.lastUpdated
// (loadProfileSwitchTreatments). A time whose window falls outside the range
// a Date can hold cannot be turned into a query.
const LONGEST_LOOKBACK = constants.ONE_DAY * 31 * 12;

function isLoadableTime(time) {
    return !isNaN(new Date(time).getTime()) && !isNaN(new Date(time - LONGEST_LOOKBACK).getTime());
}

function init(env, ctx) {

    var dataloader = {};

    dataloader.update = function update(ddata, opts, done) {

        if (opts && done == null && opts.call) {
            done = opts;
            opts = {
                lastUpdated: Date.now(),
                frame: false
            };
        }

        if (!isLoadableTime(opts.lastUpdated)) {
            return done(new Error('dataloader: lastUpdated is not a loadable time: ' + opts.lastUpdated));
        }

        if (opts.frame) {
            ddata.page = {
                frame: true,
                after: opts.lastUpdated
                    // , before: opts.
            };
        }
        ddata.lastUpdated = opts.lastUpdated;

        function loadComplete(err, result) {

            if (err) {
                console.error(err);
            }
            completeLoad(ddata, env, ctx);

            if (env.debug && env.debug.logging) {
                var counts = [];
                Object.entries(ddata).forEach(([key, value]) => {
                    if (Array.isArray(value) && value.length > 0) {
                        counts.push(key + ':' + value.length);
                    }
                });
                console.debug('Load Complete:', counts.join(', '));
            }
            done(err, result);
        }

        // clear data we'll get from the cache

        ddata.treatments = [];
        ddata.devicestatus = [];
        ddata.entries = [];

        ddata.dbstats = {};

        tasks.parallel([
            loadEntries.bind(null, ddata, ctx)
            , loadTreatments.bind(null, ddata, ctx)
            , loadProfile.bind(null, ddata, ctx)
            , loadFood.bind(null, ddata, ctx)
            , loadDeviceStatus.bind(null, ddata, env, ctx)
            , loadActivity.bind(null, ddata, ctx)
            , loadDatabaseStats.bind(null, ddata, ctx)
        ], loadComplete);

    };

    return dataloader;

}

// One query definition serves resident loading and private raw caches. Raw
// readers keep the same window/order without computing unused clinical arrays.
function rawQuery (logical, ddata, ctx, env) {
    const framed = ddata.page && ddata.page.frame;
    let longLoad;
    if (logical === 'entries') longLoad = Math.round(constants.TWO_DAYS);
    else if (logical === 'treatments') longLoad = Math.round(constants.ONE_DAY * 2.5);
    else if (logical === 'devicestatus') longLoad = env.extendedSettings.devicestatus &&
        env.extendedSettings.devicestatus.days && env.extendedSettings.devicestatus.days == 2 ? constants.TWO_DAYS : constants.ONE_DAY;
    else throw new TypeError('No raw cache query for domain');
    const span = ctx.cache.isEmpty(logical) || framed ? longLoad : constants.FIFTEEN_MINUTES;
    const stamp = value => logical === 'entries' ? value : new Date(value).toISOString();
    const range = { $gte: stamp(ddata.lastUpdated - span) };
    if (framed) range.$lte = stamp(ddata.lastUpdated);
    const field = logical === 'entries' ? 'date' : 'created_at';
    return { find: { [field]: range }, sort: { [field]: logical === 'devicestatus' ? -1 : 1 } };
}

function loadEntries(ddata, ctx, callback, attempt) {

    attempt = attempt || 0;
    const withFrame = ddata.page && ddata.page.frame;
    const cacheGeneration = ctx.cache.getRemovalGeneration('entries');
    const q = rawQuery('entries', ddata, ctx);

    var obscureDeviceProvenance = ctx.settings.obscureDeviceProvenance;
    ctx.entries.list(q, function(err, results) {

        if (err) {
            console.log("Problem loading entries");
        }
        results = admitted(ctx, 'entries', results);

        if (!err && results) {

            // a removal invalidated the cache while the query was in flight;
            // the results may contain deleted documents, so reload instead of
            // merging them into the cache
            if (!withFrame && ctx.cache.getRemovalGeneration('entries') !== cacheGeneration && attempt < 2) {
                return loadEntries(ddata, ctx, callback, attempt + 1);
            }

            const r = ctx.ddata.processRawDataForRuntime(results);
            // The loop below reads each document and builds a new one from it;
            // it never writes to what it reads, so it does not need copies.
            // A framed load answers from its own query: the cache holds the
            // live window, counted from now, not the frame (BF-204).
            let currentData;
            if (withFrame) {
                currentData = r;
            } else {
                currentData = ctx.cache.getRemovalGeneration('entries') !== cacheGeneration
                    ? ctx.cache.getDataRef('entries').reverse()
                    : ctx.cache.insertDataRef('entries', r).reverse();
            }

            const mbgs = [];
            const sgvs = [];
            const cals = [];

            currentData.forEach(function(element) {
                if (element) {
                    if (element.mbg) {
                        mbgs.push({
                            _id: element._id,
                            mgdl: Number(element.mbg),
                            mills: element.date,
                            device: obscureDeviceProvenance || element.device,
                            type: 'mbg'
                        });
                    } else if (element.sgv) {
                        sgvs.push({
                            _id: element._id,
                            mgdl: Number(element.sgv),
                            mills: element.date,
                            device: obscureDeviceProvenance || element.device,
                            direction: element.direction,
                            filtered: element.filtered,
                            unfiltered: element.unfiltered,
                            noise: element.noise,
                            rssi: element.rssi,
                            type: 'sgv'
                        });
                    } else if (element.type === 'cal') {
                        cals.push({
                            _id: element._id,
                            mills: element.date,
                            scale: element.scale,
                            intercept: element.intercept,
                            slope: element.slope,
                            type: 'cal'
                        });
                    }
                }
            });

            ddata.sgvs = sgvs;
            ddata.mbgs = mbgs;
            ddata.cals = cals;
        }
        callback();
    });
}

function loadActivity(ddata, ctx, callback) {
    var dateRange = {
        $gte: new Date(ddata.lastUpdated - (constants.ONE_DAY * 2)).toISOString()
    };
    if (ddata.page && ddata.page.frame) {
        dateRange['$lte'] = new Date(ddata.lastUpdated).toISOString();
    }

    var q = {
        find: {
            created_at: dateRange
        },
        sort: {
            created_at: 1
        }
    };

    ctx.activity.list(q, function(err, results) {

        if (err) {
            console.log("Problem loading activity data");
        }
        results = admitted(ctx, 'activity', results);

        if (!err && results) {
            var activity = [];
            results.forEach(function(element) {
                if (element) {
                    if (element.created_at) {
                        var d = new Date(element.created_at);
                        activity.push({
                            mills: d,
                            heartrate: element.heartrate,
                            steps: element.steps,
                            activitylevel: element.activitylevel
                        });
                    }
                }
            });

            ddata.activity = uniqBasedOnMills(activity);
        }
        callback();
    });
}

function loadTreatments(ddata, ctx, callback, attempt = 0) {
    const deviceChanges = ['Sensor Start', 'Sensor Change', 'Sensor Stop', 'Site Change', 'Insulin Change', 'Pump Battery Change'];
    const generation = ctx.cache.getRemovalGeneration('treatments');
    const withFrame = ddata.page && ddata.page.frame;
    tasks.parallel([
        loadTreatmentWindow.bind(null, ddata, ctx, generation),
        loadProfileSwitchTreatments.bind(null, ddata, ctx),
        ...deviceChanges.map(type => loadLatestSingle.bind(null, ddata, ctx, type))
    ], function mergeTreatments(err, [recent, ...latest]) {
        if (err) return callback(err);
        // A deletion can invalidate a targeted read as well as the window.
        // Retry the whole group, never merge a stale switch back into the cache.
        if (!withFrame && generation !== ctx.cache.getRemovalGeneration('treatments')) {
            if (attempt < 2) return loadTreatments(ddata, ctx, callback, attempt + 1);
            // Deletes keep racing the load. The cache has them applied, so it
            // replaces the window. Keep this attempt's switch and device
            // changes: the reload that follows each delete corrects them.
            recent = ctx.ddata.idMergePreferNew([], ctx.cache.getDataRef('treatments'));
        }

        // A targeted lookup may overlap the cached window. Always prefer the
        // targeted record and apply the same runtime conversions to both.
        ddata.treatments = recent;
        for (const rows of latest) {
            if (rows) ddata.treatments = mergeProcessSort(ddata.treatments, ctx.ddata.processRawDataForRuntime(rows));
        }
        const switches = latest[0];
        if (switches) {
            const active = switches.find(row => Date.parse(row.created_at) < Date.now());
            ddata.lastProfileFromSwitch = active ? active.profile : null;
        }
        callback();
    });
}

function loadTreatmentWindow(ddata, ctx, cacheGeneration, callback) {
    const withFrame = ddata.page && ddata.page.frame;
    const tq = rawQuery('treatments', ddata, ctx);

    ctx.treatments.list(tq, function(err, results) {
        results = admitted(ctx, 'treatments', results);
        if (!err && results) {

            if (!withFrame && ctx.cache.getRemovalGeneration('treatments') !== cacheGeneration) {
                return callback(null, []);
            }

            // update cache and apply to runtime data
            const r = ctx.ddata.processRawDataForRuntime(results);
            // idMergePreferNew deep-clones what it is given and does not write
            // to it, so this caller does not need copies either.
            // A framed load answers from its own query (BF-204).
            const currentData = withFrame ? r : ctx.cache.insertDataRef('treatments', r);
            return callback(null, ctx.ddata.idMergePreferNew([], currentData));
        }
        callback(null, []);
    });
}

function loadProfileSwitchTreatments(ddata, ctx, callback) {
    const tq = profileSwitchQuery(ddata.lastUpdated, !!(ddata.page && ddata.page.frame));

    ctx.treatments.list(tq, function(err, results) {
        callback(null, err ? null : admitted(ctx, 'treatments', results));
    });
}

function loadLatestSingle(ddata, ctx, dataType, callback) {

    const tq = latestSingleQuery(ddata.lastUpdated, dataType, !!(ddata.page && ddata.page.frame));

    ctx.treatments.list(tq, function(err, results) {
        callback(null, err ? null : admitted(ctx, 'treatments', results));
    });
}

function loadProfile(ddata, ctx, callback) {
    ctx.profile.last(function(err, results) {
        results = admitted(ctx, 'profile', results);
        if (!err && results) {
            var profiles = [];
            results.forEach(function(element) {
                if (element) {
                    profiles[0] = element;
                }
            });
            ddata.profiles = profiles;
        }
        callback();
    });
}

function loadFood(ddata, ctx, callback) {
    ctx.food.list(function(err, results) {
        results = admitted(ctx, 'food', results);
        if (!err && results) {
            ddata.food = results;
        }
        callback();
    });
}

function loadDeviceStatus(ddata, env, ctx, callback, attempt) {

    attempt = attempt || 0;
    const withFrame = ddata.page && ddata.page.frame;
    const cacheGeneration = ctx.cache.getRemovalGeneration('devicestatus');
    const opts = rawQuery('devicestatus', ddata, ctx, env);

    ctx.devicestatus.list(opts, function(err, results) {
        results = admitted(ctx, 'devicestatus', results);
        if (!err && results) {

            // a removal invalidated the cache while the query was in flight;
            // the results may contain deleted documents, so reload instead of
            // merging them into the cache
            if (!withFrame && ctx.cache.getRemovalGeneration('devicestatus') !== cacheGeneration && attempt < 2) {
                return loadDeviceStatus(ddata, env, ctx, callback, attempt + 1);
            }

            // update cache and apply to runtime data
            const r = ctx.ddata.processRawDataForRuntime(results);
            // eachStatus below rewrites uploaderBattery into uploader, and
            // mergeProcessSort writes _id and mills, on documents that then stay
            // in ddata for the life of the process. This caller needs copies.
            // A framed load answers from its own query, whose documents
            // nothing else holds (BF-204).
            let currentData;
            if (withFrame) {
                currentData = r;
            } else {
                currentData = ctx.cache.getRemovalGeneration('devicestatus') !== cacheGeneration
                    ? ctx.cache.getData('devicestatus')
                    : ctx.cache.insertData('devicestatus', r);
            }
            const res2 = currentData.map(function eachStatus(result) {
                if ('uploaderBattery' in result) {
                    result.uploader = {
                        battery: result.uploaderBattery
                    };
                    delete result.uploaderBattery;
                }
                return result;
            });

            ddata.devicestatus = mergeProcessSort(ddata.devicestatus, res2);
        } else {
            ddata.devicestatus = [];
        }
        callback();
    });
}

function loadDatabaseStats(ddata, ctx, callback) {
    Promise.resolve()
      .then(function () {
        return ctx.store.db.stats();
      })
      .then(function (result) {
        if (result) {
          ddata.dbstats = {
            dataSize: result.dataSize,
            indexSize: result.indexSize
          };
        }
      })
      .catch(function (err) {
        console.log("Problem loading database stats");
        if (err) {
          console.error(err);
        }
      })
      .finally(function () {
        callback();
      });
}

module.exports = init;
// Request-local raw cached reads use the same framed windows, ordering and
// normalization as the full clinical loader, without reading other domains.
module.exports.rawQuery = rawQuery;
// For the equivalence test of the merge (BF-246).
module.exports.mergeProcessSort = mergeProcessSort;
// For the stored-record tests: the step after every read has answered.
module.exports.completeLoad = completeLoad;

function profileSwitchQuery (at, framed = false) {
    var dateRange = {
        $gte: new Date(at - (constants.ONE_DAY * 31 * 12)).toISOString()
    };

    if (framed) {
        dateRange['$lte'] = new Date(at).toISOString();
    }

    // Load the latest profile switch treatment
    return {
        find: {
            eventType: 'Profile Switch',
            created_at: dateRange,
            duration: 0
        },
        sort: {
            created_at: -1
        },
        count: 1
    };

}

function latestSingleQuery (at, dataType, framed = false) {
    var dateRange = {
        $gte: new Date(at - (constants.ONE_DAY * 62)).toISOString()
    };

    if (framed) {
        dateRange['$lte'] = new Date(at).toISOString();
    }

    return {
        find: {
            eventType: {
                $eq: dataType
            },
            created_at: dateRange
        },
        sort: {
            created_at: -1
        },
        count: 1
    };

}

module.exports.profileSwitchQuery = profileSwitchQuery;
module.exports.latestSingleQuery = latestSingleQuery;
