'use strict';

var consts = require('../constants');

var moment = window.moment;
var utils = { };

function init( ) {
  return utils;
}

module.exports = init;

utils.localeDate = function localeDate(day) {
  var translate = window.Nightscout.client.translate;
  var profile = window.Nightscout.client.sbx.data.profile;
  var date;
  if (typeof day === 'string') {
    date = profile.parseInTimezone(day + 'T00:00:00');
  } else {
    date = profile.applyTimezone(moment(day));
  }
  var ret = 
    [translate('Sunday'),translate('Monday'),translate('Tuesday'),translate('Wednesday'),translate('Thursday'),translate('Friday'),translate('Saturday')][date.day()];
  ret += ' ';
  ret += date.format('L');
  return ret;
};

utils.localeDateTime = function localeDateTime(day) {
  var profile = window.Nightscout.client.sbx.data.profile;
  var date;
  if (typeof day === 'string') {
    date = profile.parseInTimezone(day + 'T00:00:00');
  } else {
    date = profile.applyTimezone(moment(day));
  }
  var ret = date.format('L LT');
  return ret;
};

// AAPS can upload mg/dL even when the report displays mmol/L. Unlabelled
// readings use the profile at the time of the event, never the BG magnitude.
utils.treatmentGlucose = function treatmentGlucose (tr, displayUnits, profile) {
  if (tr.glucose == null || String(tr.glucose).trim() === '') return '';
  const value = Number(tr.glucose);
  if (!Number.isFinite(value)) return tr.glucose;
  const label = String(tr.units || '').trim().toLowerCase();
  const units = label.includes('mmol') ? 'mmol'
    : ['mg', 'mg/dl', 'mgdl', 'mg dl'].includes(label) ? 'mg/dl'
      : profile ? profile.getUnits(undefined, Date.parse(tr.created_at)) : displayUnits;
  if (units === displayUnits) return value;
  return displayUnits === 'mmol' ? Math.round(value / consts.MMOL_TO_MGDL * 10) / 10
    : Math.round(value * consts.MMOL_TO_MGDL);
};

utils.scaledTreatmentBG = function scaledTreatmentBG(treatment,data) {
  var client = window.Nightscout.client;

  var SIX_MINS_IN_MS =  360000;
 
  function calcBGByTime(time) {
    var closeBGs = data.filter(function(d) {
      if (!d.y) {
        return false;
      } else {
        return Math.abs((new Date(d.date)).getTime() - time) <= SIX_MINS_IN_MS;
      }
    });

    var totalBG = 0;
    closeBGs.forEach(function(d) {
      totalBG += Number(d.y);
    });

    return totalBG > 0 ? (totalBG / closeBGs.length) : 450;
  }

  const glucose = utils.treatmentGlucose(treatment, client.settings.units, client.sbx?.data.profile);
  if (glucose && Number.isFinite(glucose)) return glucose;
  return client.utils.scaleMgdl(calcBGByTime(treatment.mills));
};
