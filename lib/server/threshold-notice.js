'use strict';

// Names the glucose alarm thresholds that cannot be right, once, when the
// server starts (BF-314, BF-67, BF-86). It only reads: the thresholds, the
// alarms and what the site reports about its settings stay as they are.
const { MMOL_TO_MGDL } = require('../constants');

const THRESHOLDS = { bgLow: 'BG_LOW', bgTargetBottom: 'BG_TARGET_BOTTOM', bgTargetTop: 'BG_TARGET_TOP', bgHigh: 'BG_HIGH' };

module.exports = function thresholdNotice ({ units, thresholds, thresholdsAtStart }) {
  const mmol = units === 'mmol';
  // 39 (LOW) is the lowest reading, so no reading is below a threshold of 39.
  // In mmol/L alarms compare one decimal, where 40 is 2.2 as 39 is.
  const min = mmol ? 41 : 40, max = 600;
  const shown = mgdl => Math.round(mgdl * 10) / 10 + ' mg/dL' + (mmol ? ' (' + (mgdl / MMOL_TO_MGDL).toFixed(1) + ' mmol/L)' : '');

  let below = NaN;
  const wrong = Object.entries(THRESHOLDS).map(function problem ([key, name]) {
    const used = Number(thresholds[key]);
    // The value as it was set, unless IMPORT_CONFIG has replaced it since.
    const value = Object.is(used, thresholdsAtStart.used[key]) ? thresholdsAtStart.read[key] : used;
    const fault = value < min || value > max ? ', outside ' + min + ' to ' + max + ' mg/dL'
      : used !== value || used <= below ? ', out of order' : '';
    below = used;
    // Not repeated: it could be anything, pasted by mistake.
    if (isNaN(value)) return name + ' is not a number.';
    return fault && name + ' is ' + shown(value) + fault + (used !== value ? '; ' + shown(used) + ' is used instead.' : '.');
  }).filter(Boolean);
  if (wrong.length === 0) return null;

  return {
    title: 'Check your glucose alarm thresholds'
    , message: 'These settings cannot be right, so an alarm can be missing or wrong. ' + wrong.join(' ')
      + ' From low to high they are ' + Object.values(THRESHOLDS).join(', ') + ', in ' + (mmol ? 'mmol/L from 2.3 to 29.9, or in mg/dL from ' + min + ' to ' + max + '. A number of 30 or more is read as mg/dL.' : 'mg/dL; for mmol/L, set DISPLAY_UNITS to mmol.')
      + ' Correct them and restart Nightscout. Until then, rely on the alarms of your other devices.'
      + ' To switch an alarm off on purpose, give its threshold a normal value and set ALARM_URGENT_LOW, ALARM_LOW, ALARM_HIGH or ALARM_URGENT_HIGH to off.'
    , persistent: true
    , aggregateKey: 'alarm-thresholds'
  };
};
