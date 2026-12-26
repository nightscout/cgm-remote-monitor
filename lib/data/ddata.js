'use strict';

const readContract = require('../storage/read-contract');


var times = require('../times');
var consts = require('../constants');

function jsonRoundTrip (value) {
  return JSON.parse(JSON.stringify(value));
}

var DEVICE_TYPE_FIELDS = ['uploader', 'pump', 'openaps', 'loop', 'xdripjs'];

// copy: how this ddata deep-copies plain data (default the JSON round trip;
// lib/data/json-copy.js gives the same result without the text).
// Whether a document read with shared children was given children of its own
// (a decoded identifier is the row's own and does not count).
function ownsChildren (row, source) {
  for (const key of Object.keys(source)) {
    const shared = source[key];
    if (shared !== null && typeof shared === 'object' && row[key] !== shared) return true;
  }
  return false;
}

function init ({ copy = jsonRoundTrip, runtimeHistory } = {}) {

  var ddata = {
    sgvs: []
    , treatments: []
    , mbgs: []
    , cals: []
    , profiles: []
    , devicestatus: []
    , food: []
    , activity: []
    , dbstats: {}
    , lastUpdated: 0
  };

  /**
   * Convert Mongo ids to strings and ensure all objects have the mills property for
   * significantly faster processing than constant date parsing, plus simplified
   * logic
   */
  function normalizeRawData (obj) {
    Object.keys(obj).forEach(key => {
      if (typeof obj[key] === 'object' && obj[key]) {
        if (Object.prototype.hasOwnProperty.call(obj[key], '_id') && obj[key]._id != null) {
          const id = readContract.identifier(obj[key]._id);
          if (id !== undefined) obj[key]._id = id;
        }
        if (Object.prototype.hasOwnProperty.call(obj[key], 'created_at')
            && !Object.prototype.hasOwnProperty.call(obj[key], 'mills')) {
          obj[key].mills = readContract.date(obj[key].created_at);
        }
        if (Object.prototype.hasOwnProperty.call(obj[key], 'sysTime')
            && !Object.prototype.hasOwnProperty.call(obj[key], 'mills')) {
          obj[key].mills = readContract.date(obj[key].sysTime);
        }
        if (Object.prototype.hasOwnProperty.call(obj[key], 'durationInMilliseconds')
            && !Object.prototype.hasOwnProperty.call(obj[key], 'duration')) {
          var durationInMilliseconds = readContract.number(obj[key].durationInMilliseconds) || 0;
          if (durationInMilliseconds > 0) {
            obj[key].duration = Math.round(durationInMilliseconds / 60000);
          }
        }
        if (!Object.prototype.hasOwnProperty.call(obj[key], 'endmills') || obj[key].endmills == null) {
          var baseMills = readContract.number(obj[key].mills);
          if (Number.isFinite(baseMills)) {
            obj[key].mills = baseMills;
            if (Object.prototype.hasOwnProperty.call(obj[key], 'durationInMilliseconds')) {
              var endmillsDuration = readContract.number(obj[key].durationInMilliseconds) || 0;
              if (endmillsDuration > 0) {
                obj[key].endmills = baseMills + endmillsDuration;
              }
            } else if (Object.prototype.hasOwnProperty.call(obj[key], 'duration')) {
              obj[key].endmills = baseMills + times.mins(readContract.number(obj[key].duration) || 0).msecs;
            }
          }
        }
      }
    });

    return obj;
  }

  // A complete evaluator read may identify the frozen JSON document from
  // which it was decoded. Its _id is already a JSON string, and normalizing
  // changes top-level fields only. Keep one private top-level copy and share
  // its immutable children. Cache insertion copies before plugin mutation.
  // The loader writes into the targeted treatment rows it merges, nested
  // values included (dataloader.js mergeProcessSort and loadComplete, as a
  // single site does since #8945), and those rows enter the resident working
  // set, which freezes them. So per cycle the targeted rows only (one per
  // targeted query) are copied: a document the views facade gave children of
  // its own (views/index.js privatise) is normalized as any other row, and a
  // record the previous cycle's working set froze is normalized afresh.
  ddata.processRawDataForRuntime = runtimeHistory ? rows => rows.map(row => {
    const source = runtimeHistory.documentSources?.get(row);
    if (!source || ownsChildren(row, source)) return normalizeRawData(copy([row]))[0];
    let normalized = runtimeHistory.previous?.get(source);
    if (normalized === undefined || Object.isFrozen(normalized)) normalized = normalizeRawData([{ ...source }])[0];
    runtimeHistory.current.set(source, normalized);
    return normalized;
  }) : rows => normalizeRawData(copy(rows));

  /**
   * Merge two arrays based on _id string, preferring new objects when a collision is found
   * This is used when combining data from different sources or updates to ensure:
   * - We keep the newest version of any duplicate records
   * - We preserve records that exist only in the old data
   * - We add all new records from the new data
   * @param {Array} oldData - Original array of objects with _id properties
   * @param {Array} newData - New array of objects with _id properties
   */
  ddata.idMergePreferNew = (oldData, newData) => {
    // Handle edge cases where one array is missing
    if (!newData && oldData) return oldData;
    if (!oldData && newData) return newData;    // Start with all new data (this ensures we get the newest version of any duplicates)
    // Deep clone using JSON operations since we're dealing with pure data objects
    const merged = copy(newData);

    // Look through old data for any records that don't exist in new data
    for (let i = 0; i < oldData.length; i++) {
      const oldElement = oldData[i];
      let found = false;
      // Check if this old record exists in the new data
      for (let j = 0; j < newData.length; j++) {
        if (readContract.sameIdentity(oldElement._id, newData[j]._id)
            || (oldElement.identifier && oldElement.identifier === newData[j].identifier)) {
          found = true;
          break;
        }
      }
      // If old record wasn't found in new data, add it to preserve the record
      if (!found) merged.push(oldElement);
    }

    return merged;
  };

  // Special clone function that handles MongoDB ObjectIDs
  ddata.clone = function clone () {
    // Create a shallow clone of the ddata object
    const cloned = { ...ddata };

    // Handle special types like MongoDB ObjectIDs in the cloned object
    Object.keys(cloned).forEach(key => {
      const value = cloned[key];
      if (value && value.toHexString && value.toHexString.call && value.toString && value.toString.call) {
        // Convert MongoDB ObjectIDs to strings
        cloned[key] = value.toString();
      }
    });

    return cloned;
  };

  ddata.dataWithRecentStatuses = function dataWithRecentStatuses () {
    // Clones retain these methods. Reconnects must read the completed snapshot,
    // not the live ddata whose collections are replaced during a refresh.
    var data = this;
    var results = {};
    results.devicestatus = data.recentDeviceStatus(Date.now());
    results.sgvs = data.sgvs;
    results.cals = data.cals;

    // Deep clone profiles since we'll be modifying the structure
    var profiles = JSON.parse(JSON.stringify(data.profiles));
    if (profiles && profiles[0] && profiles[0].store) {
      Object.keys(profiles[0].store).forEach(k => {
        if (k.indexOf('@@@@@') > 0) {
          delete profiles[0].store[k];
        }
      })
    }
    results.profiles = profiles;
    results.mbgs = data.mbgs;
    results.food = data.food;
    results.treatments = data.treatments;
    results.dbstats = data.dbstats;

    return results;
  }

  ddata.recentDeviceStatus = function recentDeviceStatus (time) {
    var data = this;
    // First, extract unique device-type pairs from the devicestatus entries
    // For example, if a device "pump1" has both "pump" and "loop" fields,
    // we'll create two entries: {device: "pump1", type: "pump"} and {device: "pump1", type: "loop"}
    var deviceAndTypes = data.devicestatus
      .map(function eachStatus (status) {
        return Object.keys(status)
          .filter(key => DEVICE_TYPE_FIELDS?.includes(key))
          .map(key => ({
            device: status.device,
            type: key
          }));
      })
      .flat()
      // Remove duplicate device-type combinations to prevent processing the same type multiple times
      .filter((item, index, self) =>
        index === self.findIndex(t =>
          t.device === item.device && t.type === item.type
        ));

    // For each unique device-type pair, find the 10 most recent status entries
    var rv = deviceAndTypes.map(function findMostRecent (deviceAndType) {
      return data.devicestatus
        // Match status entries for this specific device and type
        .filter(status => status.device === deviceAndType.device &&
          Object.prototype.hasOwnProperty.call(status, deviceAndType.type))
        // Only include entries up to the specified time
        .filter(status => status.mills <= time)
        // Sort by timestamp to get most recent
        .sort((a, b) => (a.mills || 0) - (b.mills || 0))
        // Take the last 10 entries
        .slice(-10);
    });

    // Flatten the array of arrays into a single array of status entries
    var merged = rv.flat();

    // Process the merged results:
    // 1. Ensure entries are valid objects
    // 2. Remove duplicates based on _id
    // 3. Sort by timestamp
    rv = merged
      .filter(item => typeof item === 'object' && item !== null)
      .filter((item, index, self) =>
        index === self.findIndex(t => t._id === item._id))
      .sort((a, b) => (a.mills || 0) - (b.mills || 0));

    return rv;
  };

  /**
   * Sort positions in `list` by mills, keeping the source position so callers can
   * replay candidates in source order. Cutting order is observable: it decides which
   * event ends up carrying `cutting` (rendered as the profile-switch label in
   * lib/client/renderer.js and lib/report_plugins/daytoday.js), so a window lookup
   * must not reorder the events it hands back.
   */
  function millsOrder (list) {
    var entries = new Array(list.length);
    for (var i = 0; i < list.length; i++) {
      entries[i] = { mills: list[i].mills, at: i };
    }
    entries.sort(function byMills (a, b) { return a.mills - b.mills; });
    return entries;
  }

  /** First entry strictly after `mills`. */
  function firstAfter (entries, mills) {
    var lo = 0
      , hi = entries.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (entries[mid].mills <= mills) { lo = mid + 1; } else { hi = mid; }
    }
    return lo;
  }

  ddata.processDurations = function processDurations (treatments, keepzeroduration) {
    // Ensure treatments with same timestamp are only processed once.
    // Keeps the first occurrence, as the previous filter/findIndex pair did.
    var seenMills = new Set();
    treatments = treatments.filter(function firstPerMills (treatment) {
      if (seenMills.has(treatment.mills)) { return false; }
      seenMills.add(treatment.mills);
      return true;
    });

    // Find all events that mark the end of a duration (events without a duration field)
    var endevents = treatments.filter(function filterEnd (t) {
      return !t.duration;
    });

    // Helper function to cut durations if they overlap with end events
    // For example: if a temp basal duration overlaps with a basal change,
    // cut the temp basal duration to end when the basal changes
    function cutIfInInterval (base, end) {
      if (base.mills < end.mills && base.mills + times.mins(base.duration).msecs > end.mills) {
        base.duration = times.msecs(end.mills - base.mills).mins;
        if (end.profile) {
          base.cuttedby = end.profile;
          end.cutting = base.profile;
        }
      }
    }

    // Only events strictly after `base` and inside its current window can cut it, so
    // look those up instead of scanning every event against every other event. The
    // window is re-read per base from its current duration, which is the widest it
    // can still be, and candidates are replayed in source order — so this visits
    // exactly the pairs the previous nested scan acted on, in the same sequence.
    function cutByCandidates (base, candidates, entries) {
      if (!base.duration) { return; }
      var limit = base.mills + times.mins(base.duration).msecs;
      var picked = [];
      for (var k = firstAfter(entries, base.mills); k < entries.length; k++) {
        if (entries[k].mills >= limit) { break; }
        picked.push(entries[k].at);
      }
      if (picked.length > 1) {
        picked.sort(function ascending (a, b) { return a - b; });
      }
      for (var p = 0; p < picked.length; p++) {
        cutIfInInterval(base, candidates[picked[p]]);
      }
    }

    var endEntries = millsOrder(endevents);
    var allEntries = millsOrder(treatments);

    // cut by end events
    treatments.forEach(function allTreatments (t) {
      cutByCandidates(t, endevents, endEntries);
    });

    // cut by overlaping events
    treatments.forEach(function allTreatments (t) {
      cutByCandidates(t, treatments, allEntries);
    });

    if (keepzeroduration) {
      return treatments;
    } else {
      return treatments.filter(function filterEnd (t) {
        return t.duration;
      });
    }
  };

  /**
   * Infer the effective end of an AAPS infinite DISABLED_LOOP from a later running mode.
   * The input is not mutated; only treatments whose duration is changed are cloned,
   * and no changes are persisted to MongoDB.
   */
  ddata.normalizeAapsRunningModes = function normalizeAapsRunningModes (treatments) {
    var infiniteDurationInMinutes = 2147483647;
    var infiniteDurationInMilliseconds = times.mins(infiniteDurationInMinutes).msecs;
    var openEndedWireDurationInMinutes = times.days(365 * 10).mins;
    var openEndedWireDurationInMilliseconds = times.days(365 * 10).msecs;
    var runningModes = ['CLOSED_LOOP', 'OPEN_LOOP', 'CLOSED_LOOP_LGS'];
    var normalized = treatments.slice();
    var pendingDisabledIndexes = {};
    var orderedIndexes = normalized.map(function treatmentIndex (treatment, index) {
      return index;
    }).filter(function hasValidMills (index) {
      var mills = normalized[index].mills;
      return mills != null
        && (typeof mills === 'number' || typeof mills === 'string')
        && !(typeof mills === 'string' && mills.trim() === '')
        && Number.isFinite(Number(mills));
    }).sort(function sortByMills (firstIndex, secondIndex) {
      return Number(normalized[firstIndex].mills) - Number(normalized[secondIndex].mills)
        || firstIndex - secondIndex;
    });

    function sourceKey (treatment) {
      if (treatment.pumpSerial != null) {
        return 'pump:' + (treatment.pumpType || '') + ':' + treatment.pumpSerial;
      }
      if (treatment.enteredBy) {
        return 'enteredBy:' + treatment.enteredBy;
      }
      return 'default';
    }

    // The duration fields are read with readContract.number: a stored value
    // that is an object or an array reads as no duration, never a throw.
    var number = readContract.number;

    function isInfiniteDisabledLoop (treatment) {
      // AAPS reports originalDuration in milliseconds.
      return treatment.mode === 'DISABLED_LOOP'
        && (number(treatment.duration) >= infiniteDurationInMinutes
          || number(treatment.durationInMilliseconds) >= infiniteDurationInMilliseconds
          || number(treatment.originalDuration) >= infiniteDurationInMilliseconds
          || isOpenEndedWireDisabledLoop(treatment));
    }

    // Newer AAPS uploads an open-ended DISABLED_LOOP as a 10 year duration
    // with originalDuration 0; a finite disable keeps its own originalDuration.
    function isOpenEndedWireDisabledLoop (treatment) {
      return (treatment.originalDuration == null || number(treatment.originalDuration) === 0)
        && (number(treatment.duration) >= openEndedWireDurationInMinutes
          || number(treatment.durationInMilliseconds) >= openEndedWireDurationInMilliseconds);
    }

    orderedIndexes.forEach(function normalizeRunningMode (index) {
      var treatment = normalized[index];
      if (treatment.eventType !== 'OpenAPS Offline' || treatment.isValid === false) {
        return;
      }

      var key = sourceKey(treatment);
      if (isInfiniteDisabledLoop(treatment)) {
        if (!Object.prototype.hasOwnProperty.call(pendingDisabledIndexes, key)) {
          pendingDisabledIndexes[key] = [];
        }
        pendingDisabledIndexes[key].push(index);
        return;
      }

      if (runningModes.indexOf(treatment.mode) === -1
          || !Object.prototype.hasOwnProperty.call(pendingDisabledIndexes, key)) {
        return;
      }

      var enabledMills = Number(treatment.mills);
      var stillPending = pendingDisabledIndexes[key].filter(function closeDisabledLoop (pendingDisabledIndex) {
        var pendingDisabled = normalized[pendingDisabledIndex];
        var durationInMilliseconds = enabledMills - Number(pendingDisabled.mills);
        if (durationInMilliseconds <= 0) {
          return true;
        }

        pendingDisabled = Object.assign({}, pendingDisabled);
        pendingDisabled.duration = times.msecs(durationInMilliseconds).mins;
        pendingDisabled.durationInMilliseconds = durationInMilliseconds;
        pendingDisabled.endmills = enabledMills;
        normalized[pendingDisabledIndex] = pendingDisabled;
        return false;
      });
      if (stillPending.length) {
        pendingDisabledIndexes[key] = stillPending;
      } else {
        delete pendingDisabledIndexes[key];
      }
    });

    return normalized;
  };

  // A treatment stored with a missing or non-text eventType (written before
  // every path checked its type, or by a path that admits it) matches no
  // event, rather than stopping the processing of every treatment.
  function eventTypeIncludes (t, text) {
    return typeof t.eventType === 'string' && t.eventType.indexOf(text) > -1;
  }

  ddata.processTreatments = function processTreatments (preserveOrignalTreatments) {
    ddata.treatments = ddata.normalizeAapsRunningModes(ddata.treatments);

    // filter & prepare 'Site Change' events
    ddata.sitechangeTreatments = ddata.treatments.filter(function filterSensor (t) {
      return eventTypeIncludes(t, 'Site Change');
    }).sort(function(a, b) {
      return a.mills > b.mills;
    });

    // filter & prepare 'Insulin Change' events
    ddata.insulinchangeTreatments = ddata.treatments.filter(function filterInsulin (t) {
      return eventTypeIncludes(t, 'Insulin Change');
    }).sort(function(a, b) {
      return a.mills > b.mills;
    });

    // filter & prepare 'Pump Battery Change' events
    ddata.batteryTreatments = ddata.treatments.filter(function filterSensor (t) {
      return eventTypeIncludes(t, 'Pump Battery Change');
    }).sort(function(a, b) {
      return a.mills > b.mills;
    });

    // filter & prepare 'Sensor' events
    ddata.sensorTreatments = ddata.treatments.filter(function filterSensor (t) {
      return eventTypeIncludes(t, 'Sensor');
    }).sort(function(a, b) {
      return a.mills > b.mills;
    });

    // filter & prepare 'Profile Switch' events
    var profileTreatments = ddata.treatments.filter(function filterProfiles (t) {
      return t.eventType === 'Profile Switch';
    }).sort(function(a, b) {
      return a.mills > b.mills;
    });
    if (preserveOrignalTreatments)
      profileTreatments = JSON.parse(JSON.stringify(profileTreatments));
    ddata.profileTreatments = ddata.processDurations(profileTreatments, true);

    // filter & prepare 'Combo Bolus' events
    ddata.combobolusTreatments = ddata.treatments.filter(function filterComboBoluses (t) {
      return t.eventType === 'Combo Bolus';
    }).sort(function(a, b) {
      return a.mills > b.mills;
    });

    // filter & prepare temp basals
    var tempbasalTreatments = ddata.treatments.filter(function filterBasals (t) {
      return eventTypeIncludes(t, 'Temp Basal');
    });
    if (preserveOrignalTreatments)
      tempbasalTreatments = JSON.parse(JSON.stringify(tempbasalTreatments));
    ddata.tempbasalTreatments = ddata.processDurations(tempbasalTreatments, false);

    // filter temp target
    var tempTargetTreatments = ddata.treatments.filter(function filterTargets (t) {
      return eventTypeIncludes(t, 'Temporary Target');
    });

    function convertTempTargetTreatmentUnites (_treatments) {
      // Create deep copy to avoid modifying original treatments
      let treatments = JSON.parse(JSON.stringify(_treatments));

      for (let i = 0; i < treatments.length; i++) {
        let t = treatments[i];
        let converted = false;

        // Handle explicit mmol units
        // Convert blood glucose targets from mmol/L to mg/dL if specified in mmol
        if (Object.prototype.hasOwnProperty.call(t,'units')) {
          if (t.units == 'mmol') {
            //convert to mgdl using the constant conversion factor
            t.targetTop = t.targetTop * consts.MMOL_TO_MGDL;
            t.targetBottom = t.targetBottom * consts.MMOL_TO_MGDL;
            t.units = 'mg/dl';
            converted = true;
          }
        }

        // Safety check: if no units specified but values are in mmol range (below 20),
        // assume they're mmol/L and convert to mg/dL
        // This prevents dangerously low targets from incorrect unit assumptions
        if (!converted && (t.targetTop < 20 || t.targetBottom < 20)) {
          t.targetTop = t.targetTop * consts.MMOL_TO_MGDL;
          t.targetBottom = t.targetBottom * consts.MMOL_TO_MGDL;
          t.units = 'mg/dl';
        }
      }
      return treatments;
    }

    // Only clone treatments if we need to preserve the originals
    if (preserveOrignalTreatments)
      tempTargetTreatments = JSON.parse(JSON.stringify(tempTargetTreatments));
    // Convert units and process durations
    tempTargetTreatments = convertTempTargetTreatmentUnites(tempTargetTreatments);
    ddata.tempTargetTreatments = ddata.processDurations(tempTargetTreatments, false);

  };

  return ddata;

}

module.exports = init;
