'use strict';

const times = require('../times');
function init(ctx) {
  var moment = ctx.moment;
  var translate = ctx.language.translate;
  var utils = require('../utils')(ctx);

  var iob = {
    name: 'iob'
    , label: 'Insulin-on-Board'
    , pluginType: 'pill-major'
  };

  iob.getClientPrefs = () => [{label: 'Show OpenAPS insulin activity', id: 'showActivity', type: 'boolean'}];

  iob.RECENCY_THRESHOLD = times.mins(30).msecs;

  iob.setProperties = function setProperties(sbx) {
    sbx.offerProperty('iob', function setIOB ( ) {
      return iob.calcTotal(sbx.data.treatments, sbx.data.devicestatus, sbx.data.profile, sbx.time);
    });
  };

  iob.calcTotal = function calcTotal(treatments, devicestatus, profile, time, spec_profile) {
    if (time === undefined) {
      time = Date.now();
    }

    var result = iob.lastIOBDeviceStatus(devicestatus, time);

    var treatmentResult = (treatments !== undefined && treatments.length) ? iob.fromTreatments(treatments, profile, time, spec_profile) : {};

    if (utils.isEmpty(result)) {
      result = treatmentResult;
    } else if (treatmentResult.iob) {
      result.treatmentIob = +(Math.round(treatmentResult.iob + "e+3")  + "e-3");
    }
    if (result.iob) result.iob = +(Math.round(result.iob + "e+3")  + "e-3");
    return addDisplay(result);
  };

  function addDisplay(iob) {
    if (utils.isEmpty(iob) || iob.iob === undefined) {
      return {};
    }
    var display = utils.toFixed(iob.iob);
    return Object.assign({}, iob, {
      display: display
      , displayLine: 'IOB: ' + display + 'U'
    });
  }
  iob.isDeviceStatusAvailable = function isDeviceStatusAvailable (devicestatus) {
    return Array.isArray(devicestatus) && devicestatus
        .map(iob.fromDeviceStatus)
        .filter(item => !utils.isEmpty(item))
        .length > 0;
  };

  function isNumeric (value) {
    return Number.isFinite(value) ||
      (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)));
  }

  iob.lastIOBDeviceStatus = function lastIOBDeviceStatus(devicestatus, time) {
    // Handle cases where devicestatus is undefined, null, or not an array
    if (!Array.isArray(devicestatus)) {
      return {};
    }

    if (time && time.getTime) {
      time = time.getTime();
    }
    var futureMills = time + times.mins(5).msecs; //allow for clocks to be a little off
    var recentMills = time - iob.RECENCY_THRESHOLD;

    // All IOBs
    var iobs = devicestatus
      .filter(function (iobStatus) {
        return iobStatus.mills <= futureMills && iobStatus.mills >= recentMills;
      })
      .map(iob.fromDeviceStatus)
      // A fresh upload can contain an old IOB measurement. Check its own
      // timestamp before applying the Loop preference, including in retro mode.
      .filter(item => isNumeric(item.iob) && item.mills >= recentMills && item.mills <= futureMills)
      .sort((a, b) => a.mills - b.mills);
    var loopIOBs = iobs.filter(function (iobStatus) {
      return iobStatus.source === 'Loop';
    });    // Loop uploads both Loop IOB and pump-reported IOB, prioritize Loop IOB if available

    // Get the most recent IOB entry, preferring Loop entries if available
    return loopIOBs[loopIOBs.length - 1] || iobs[iobs.length - 1];
  };
  iob.IOBDeviceStatusesInTimeRange = function IOBDeviceStatusesInTimeRange (devicestatus, from, to) {
    // Handle cases where devicestatus is undefined, null, or not an array
    if (!Array.isArray(devicestatus)) {
      return [];
    }

    return devicestatus
      .filter(function (iobStatus) {
        return iobStatus.mills > from && iobStatus.mills < to;
      })
      .map(iob.fromDeviceStatus)
      .filter(item => !utils.isEmpty(item))
      .sort((a, b) => (a.mills || 0) - (b.mills || 0));
  };
  // The time of a device-reported IOB: its own timestamp, or, when it has
  // none or one that is not a time, the device status's. Without the
  // fallback an untimestamped IOB was dated now and sorted as the newest
  // (BF-206).
  function deviceIOBMills (timestamp, devicestatusEntry) {
    if (timestamp != null) {
      var stamped = moment(timestamp);
      if (stamped.isValid()) return stamped.valueOf();
    }
    if (devicestatusEntry.mills != null) return devicestatusEntry.mills;
    return devicestatusEntry.created_at ? new Date(devicestatusEntry.created_at).getTime() : undefined;
  }

  iob.fromDeviceStatus = function fromDeviceStatus(devicestatusEntry) {
    var iobOpenAPS = devicestatusEntry?.openaps?.iob;
    var iobLoop = devicestatusEntry?.loop?.iob;
    var iobPump = devicestatusEntry?.pump?.iob;

    if (typeof iobOpenAPS === 'object' && iobOpenAPS !== null) {

      //hacks to support AMA iob array with time fields instead of timestamp fields
      iobOpenAPS = Array.isArray(iobOpenAPS) ? iobOpenAPS[0] : iobOpenAPS;

      // array could still be empty, handle as null
      if (utils.isEmpty(iobOpenAPS)) {
        return {};
      }

      if (iobOpenAPS.time) {
        iobOpenAPS.timestamp = iobOpenAPS.time;
      }

      return {
        iob: iobOpenAPS.iob
        , basaliob: iobOpenAPS.basaliob
        , activity: iobOpenAPS.activity
        , source: 'OpenAPS'
        , device: devicestatusEntry.device
        , mills: deviceIOBMills(iobOpenAPS.timestamp, devicestatusEntry)
      };
    } else if (typeof iobLoop === 'object' && iobLoop !== null) {
      return {
        iob: iobLoop.iob
        , source: 'Loop'
        , device: devicestatusEntry.device
        , mills: deviceIOBMills(iobLoop.timestamp, devicestatusEntry)
      };
    } else if (typeof iobPump === 'object' && iobPump !== null) {
      return {
        iob: isNumeric(iobPump.iob) ? iobPump.iob : iobPump.bolusiob
        , source: devicestatusEntry.connect !== undefined ? 'MM Connect' : undefined
        , device: devicestatusEntry.device
        , mills: devicestatusEntry.mills
      };
    } else {
      return {};
    }
  };

  iob.fromTreatments = function fromTreatments(treatments, profile, time, spec_profile) {
    var totalIOB = 0
      , totalActivity = 0;

    var lastBolus = null;
    var hasInsulin = false;
    treatments?.forEach(function eachTreatment(treatment) {
      if (treatment.mills != null && treatment.mills <= time && isNumeric(treatment.insulin)) {
        if (Number(treatment.insulin) > 0) hasInsulin = true;
        var tIOB = iob.calcTreatment(treatment, profile, time, spec_profile);
        if (tIOB.iobContrib > 0) {
          lastBolus = treatment;
        }
        if (tIOB && tIOB.iobContrib) { totalIOB += tIOB.iobContrib; }
        // units: BG (mg/dL or mmol/L)
        if (tIOB && tIOB.activityContrib) { totalActivity += tIOB.activityContrib; }
      }
    });

    // A note or carb entry alone cannot establish zero IOB. A recorded
    // bolus still supports a calculated zero after its effect has ended.
    if (!hasInsulin) return {};

    return {
      iob: +(Math.round(totalIOB + "e+3")  + "e-3")
      , activity: totalActivity
      , lastBolus: lastBolus
      , source: translate('Care Portal')
    };
  };

  iob.calcTreatment = function calcTreatment(treatment, profile, time, spec_profile) {

    var dia = 3
      , sens = 0;

    if (profile !== undefined) {
      dia = profile.getDIA(time, spec_profile) || 3;
      sens = profile.getSensitivity(time, spec_profile);
    }

    var scaleFactor = 3.0 / dia
      , peak = 75
      , result = {
          iobContrib: 0
          , activityContrib: 0
        };

    if (treatment.insulin) {
      var bolusTime = treatment.mills;
      var minAgo = scaleFactor * (time - bolusTime) / 1000 / 60;

      if (minAgo < peak) {
        var x1 = minAgo / 5 + 1;
        result.iobContrib = treatment.insulin * (1 - 0.001852 * x1 * x1 + 0.001852 * x1);
        // units: BG (mg/dL)  = (BG/U) *    U insulin     * scalar
        result.activityContrib = sens * treatment.insulin * (2 / dia / 60 / peak) * minAgo;

      } else if (minAgo < 180) {
        var x2 = (minAgo - 75) / 5;
        result.iobContrib = treatment.insulin * (0.001323 * x2 * x2 - 0.054233 * x2 + 0.55556);
        result.activityContrib = sens * treatment.insulin * (2 / dia / 60 - (minAgo - peak) * 2 / dia / 60 / (60 * 3 - peak));
      }

    }

    return result;

  };

  iob.updateVisualisation = function updateVisualisation(sbx) {
    var info = [];

    var prop = sbx.properties.iob;

    if (prop.lastBolus) {
      var when = new Date(prop.lastBolus.mills).toLocaleTimeString();
      var amount = sbx.roundInsulinForDisplayFormat(Number(prop.lastBolus.insulin)) + 'U';
      info.push({ label: translate('Last Bolus'), value: amount + ' @ ' + when });
    }
    if (prop.basaliob !== undefined) {
      info.push({ label: translate('Basal IOB'), value: prop.basaliob.toFixed(2) });
    }
    if (prop.source !== undefined) {
      info.push({ label: translate('Source'), value: prop.source });
    }
    if (prop.device !== undefined) {
      info.push({ label: translate('Device'), value: prop.device });
    }

    if (prop.treatmentIob !== undefined) {
      info.push({label: '------------', value: ''});
      info.push({ label: translate('Careportal IOB'), value: prop.treatmentIob.toFixed(2) });
    }

    if (sbx.data && sbx.time != null && Number.isFinite(prop.mills)) {
      info.push({ label: translate('Time'), value: utils.timeFormat(moment(prop.mills), sbx) });
    }

    var value = (prop.display !== undefined ? sbx.roundInsulinForDisplayFormat(prop.display) : '---') + 'U';

    // Only controller-reported activity has these units. Treatment-derived
    // activity includes sensitivity and cannot be displayed as U/min.
    if (sbx.extendedSettings?.showActivity === true && prop.source === 'OpenAPS' && Number.isFinite(prop.activity)) {
      value += ' ' + translate('Activity') + ' ' + prop.activity + ' U/min';
    }
    sbx.pluginBase.updatePillText(iob, {
      value: value
      , label: translate('IOB')
      , info: info
    });

  };

  function virtAsstIOBIntentHandler (callback, slots, sbx) {

    const value = getIob(sbx);
    const message = value == null ? translate('virtAsstUnknown')
      : translate('virtAsstIobIntent', {params: [value]});
    callback(translate('virtAsstTitleCurrentIOB'), message);
  }

  function virtAsstIOBRollupHandler (slots, sbx, callback) {
    const value = getIob(sbx);
    const message = value == null ? '' : translate('virtAsstIob', {params: [value]});
    callback(null, {results: message, priority: 2});
  }

  function getIob(sbx) {
    const value = sbx?.properties?.iob?.iob;
    if (!isNumeric(value)) return null;
    return Number(value) === 0 ? translate('virtAsstNoInsulin')
      : translate('virtAsstIobUnits', {params: [utils.toFixed(Number(value))]});
  }

  iob.virtAsst = {
    rollupHandlers: [{
      rollupGroup: 'Status'
      , rollupName: 'current iob'
      , rollupHandler: virtAsstIOBRollupHandler
    }]
    , intentHandlers: [{
      intent: 'MetricNow'
      , metrics: ['iob', 'insulin on board']
      , intentHandler: virtAsstIOBIntentHandler
    }]
  };

  return iob;

}

module.exports = init;
