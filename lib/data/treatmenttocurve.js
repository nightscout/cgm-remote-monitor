'use strict';

var consts = require('../constants');
var logPrivacy = require('../server/log-privacy');

const MAX_BG_MMOL = 22;
const MAX_BG_MGDL = MAX_BG_MMOL * consts.MMOL_TO_MGDL;

const { isWriteToSharedState } = require('./stored-record-guard');

// guard (optional, stored-record-guard.js forContext): a treatment the fit
// throws on is kept without a glucose value, and the field is reported;
// without one the throw reaches the caller, as before.
module.exports = function fitTreatmentsToBGCurve (ddata, env, ctx, guard) {

  var settings = env.settings;
  var rawbg = require('../plugins/rawbg')({
    settings: settings
    , language: ctx.language
  });

  // The usable sgvs, built once per call. When their mills are finite and non-decreasing
  // the before/after lookups are binary searches; otherwise the original scans are kept.
  // Tie rule: before is the last element in array order with mills <= t, after is the
  // first with mills >= t.
  var curveCache;
  function getCurve () {
    if (curveCache) return curveCache;
    var withBGs = ddata.sgvs.filter(function (d) {
      return d.mgdl >= 39 || settings.isEnabled('rawbg');
    });
    var sorted = true;
    for (var i = 0; i < withBGs.length; i++) {
      var m = withBGs[i].mills;
      if (!Number.isFinite(m) || (i > 0 && m < withBGs[i - 1].mills)) { sorted = false; break; }
    }
    if (sorted) {
      curveCache = {
        before: function (t) {
          // first index whose mills <= t fails, minus one
          var lo = 0, hi = withBGs.length;
          while (lo < hi) {
            var mid = (lo + hi) >>> 1;
            if (withBGs[mid].mills <= t) lo = mid + 1; else hi = mid;
          }
          return lo > 0 ? withBGs[lo - 1] : undefined;
        }
        , after: function (t) {
          var lo = 0, hi = withBGs.length;
          while (lo < hi) {
            var mid = (lo + hi) >>> 1;
            if (withBGs[mid].mills >= t) hi = mid; else lo = mid + 1;
          }
          return withBGs[lo];
        }
      };
    } else {
      curveCache = {
        before: function (t) {
          for (var j = withBGs.length - 1; j >= 0; j--) {
            if (withBGs[j].mills <= t) return withBGs[j];
          }
        }
        , after: function (t) {
          return withBGs.find(function (d) { return d.mills >= t; });
        }
      };
    }
    return curveCache;
  }

  function updateTreatmentBG (treatment) {
    function mgdlByTime () {

      var curve = getCurve();
      var beforeTreatment = curve.before(treatment.mills);
      var afterTreatment = curve.after(treatment.mills);

      var mgdlBefore = mgdlValue(beforeTreatment) || calcRaw(beforeTreatment);
      var mgdlAfter = mgdlValue(afterTreatment) || calcRaw(afterTreatment);

      var calcedBG = 0;
      if (mgdlBefore && mgdlAfter) {
        calcedBG = (mgdlBefore + mgdlAfter) / 2;
      } else if (mgdlBefore) {
        calcedBG = mgdlBefore;
      } else if (mgdlAfter) {
        calcedBG = mgdlAfter;
      }

      return Math.round(calcedBG) || 180;
    }

    function mgdlValue (entry) {
      return entry && entry.mgdl >= 39 && Number(entry.mgdl);
    }

    /**
     * Calculate raw blood glucose values using calibration data
     * @param {Object} entry - The entry to calculate raw values for
     * @returns {number|undefined} - The calculated raw value or undefined
     */
    function calcRaw (entry) {
      var raw;
      if (entry && settings.isEnabled('rawbg')) {
        var cal = ddata.cals?.[ddata.cals?.length - 1];
        if (cal) {
          raw = rawbg.calc(entry, cal);
        }
      }
      return raw;
    }

    //to avoid checking if eventType is null everywhere, just default it here
    treatment.eventType = treatment.eventType || '';

    if (treatment.glucose && isNaN(treatment.glucose)) {
      console.warn('found an invalid glucose value', logPrivacy.recordForLog(treatment, { collection: 'treatments', debug: logPrivacy.debugLogging(env) }));
    } else if (treatment.glucose && treatment.units) {
      // 'mmol', 'mmol/L', 'mmol/l' are mmol/L; anything else is mg/dl, as profile.getUnits() reads it
      if (String(treatment.units).toLowerCase().includes('mmol')) {
        treatment.mmol = Math.min(Number(treatment.glucose), MAX_BG_MMOL);
      } else {
        treatment.mgdl = Math.min(Number(treatment.glucose), MAX_BG_MGDL);
      }
    } else if (treatment.glucose) {
      //no units, assume everything is the same
      //console.warn('found a glucose value without any units, maybe from an old version?', pick(treatment, ['_id', 'created_at', 'enteredBy']));
      var units = settings.units === 'mmol' ? 'mmol' : 'mgdl';

      treatment[units] = settings.units === 'mmol' ? Math.min(Number(treatment.glucose), MAX_BG_MMOL) : Math.min(Number(treatment.glucose), MAX_BG_MGDL);
    } else {
      treatment.mgdl = mgdlByTime();
    }
  }

  if (guard && Array.isArray(ddata.treatments)) {
    // Per field: a treatment whose glucose cannot be placed on the curve
    // keeps its other fields and is drawn without a glucose value.
    ddata.treatments.forEach(function fitOne (treatment) {
      try {
        updateTreatmentBG(treatment);
      } catch (err) {
        if (isWriteToSharedState(err)) throw err;
        if (treatment && typeof treatment === 'object') {
          delete treatment.mgdl;
          delete treatment.mmol;
        }
        guard.ignoredField('treatments', treatment, 'glucose');
      }
    });
  } else {
    ddata.treatments?.forEach(updateTreatmentBG);
  }

};
