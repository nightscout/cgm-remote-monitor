'use strict';

// Names the glucose alarm thresholds that cannot be right, once, when the
// server starts (BF-314, BF-67, BF-86). It only reads: the thresholds, the
// alarms and what the site reports about its settings stay as they are.
const constants = require('../constants');

// The range a threshold can plausibly have, in mg/dl.
const MIN = 30, MAX = 600;
// Simple alarms look only at readings above this (lib/plugins/simplealarms.js).
const LOWEST_READING = 39;

const THRESHOLDS = [
  { key: 'bgLow', name: 'BG_LOW', low: true, alarm: 'urgent low alarm', on: 'alarmUrgentLow', onName: 'ALARM_URGENT_LOW'
    , order: 'below BG_TARGET_BOTTOM', ordered: t => !(t.bgLow >= t.bgTargetBottom) }
  , { key: 'bgTargetBottom', name: 'BG_TARGET_BOTTOM', low: true, target: true, alarm: 'low alarm', on: 'alarmLow', onName: 'ALARM_LOW'
    , order: 'below BG_TARGET_TOP', ordered: t => !(t.bgTargetBottom >= t.bgTargetTop) }
  , { key: 'bgTargetTop', name: 'BG_TARGET_TOP', target: true, alarm: 'high alarm', on: 'alarmHigh', onName: 'ALARM_HIGH'
    , order: 'above BG_TARGET_BOTTOM', ordered: () => true }
  , { key: 'bgHigh', name: 'BG_HIGH', alarm: 'urgent high alarm', on: 'alarmUrgentHigh', onName: 'ALARM_URGENT_HIGH'
    , order: 'above BG_TARGET_TOP', ordered: t => !(t.bgHigh <= t.bgTargetTop) }
];

const isMmol = settings => String(settings.units).toLowerCase().includes('mmol');

function shown (value, settings) {
  const mgdl = Math.round(value * 10) / 10 + ' mg/dL';
  return isMmol(settings) ? mgdl + ' (' + (value / constants.MMOL_TO_MGDL).toFixed(1) + ' mmol/L)' : mgdl;
}

// What the threshold in use does to its alarm.
function effect (threshold, used, settings) {
  const parts = [];
  const simple = settings.isEnabled('simplealarms');
  if (simple && !settings[threshold.on]) {
    parts.push('The ' + threshold.alarm + ' is switched off by ' + threshold.onName + '.');
  } else if (simple) {
    const never = isNaN(used) || (threshold.low ? used <= LOWEST_READING : used > MAX);
    const always = threshold.low ? used > MAX : used <= LOWEST_READING;
    parts.push('The ' + threshold.alarm + (never ? ' never sounds.'
      : always ? ' applies to every reading.'
        : ' is for readings ' + (threshold.low ? 'below ' : 'above ') + shown(used, settings) + '.'));
  } else {
    parts.push('Simple alarms are not enabled, so it sounds no alarm.');
  }
  if (settings.isEnabled('ar2')) {
    parts.push(threshold.target ? 'Predictive alarms still sound, but can name the wrong direction or none.'
      : 'Predictive alarms do not use it.');
  }
  return parts.join(' ');
}

// The one notice for all thresholds that cannot be right, or null. A value that
// is not a number is not repeated: it could be anything, pasted by mistake.
function thresholdNotice (settings) {
  const given = settings.thresholdsGiven();
  const inUse = settings.thresholds;
  let mmolLikely = false;

  const lines = THRESHOLDS.map(function describe (threshold) {
    const atStart = given[threshold.key];
    // IMPORT_CONFIG replaces a threshold after the settings were read, and
    // nothing converts or reorders it then.
    const imported = !Object.is(inUse[threshold.key], atStart.used);
    const used = Number(inUse[threshold.key]);
    const read = imported ? used : atStart.read;
    const moved = !Object.is(read, used);

    let wrong;
    if (isNaN(read)) wrong = 'is not a number';
    else if (read < MIN || read > MAX) wrong = 'is ' + shown(read, settings) + ', outside ' + MIN + ' to ' + MAX + ' mg/dL';
    else if (moved || !threshold.ordered(inUse)) wrong = 'is ' + shown(read, settings) + ', which is not ' + threshold.order;
    else return null;

    if (!isMmol(settings) && read > 0 && read < MIN) mmolLikely = true;
    const source = imported ? ' (from IMPORT_CONFIG)' : atStart.set ? '' : ' (not set, so the default)';
    const instead = isNaN(used) ? 'No value is used instead.'
      : moved ? shown(used, settings) + ' is used instead.' : 'It is used as it is.';
    return threshold.name + source + ' ' + wrong + '. ' + instead + ' ' + effect(threshold, used, settings);
  }).filter(Boolean);

  if (lines.length === 0) return null;

  return {
    title: 'Check your glucose alarm thresholds'
    , message: 'These settings cannot be right, so an alarm can be missing, weaker or at another level than you meant. '
      + lines.join(' ')
      + (mmolLikely ? ' This site reads thresholds as mg/dL. For mmol/L, set DISPLAY_UNITS to mmol.' : '')
      + ' Correct the settings and restart Nightscout. Until then, rely on the alarms of your other devices.'
      + ' To switch an alarm off on purpose, leave its threshold at a normal value and set '
      + 'ALARM_URGENT_LOW, ALARM_LOW, ALARM_HIGH or ALARM_URGENT_HIGH to off.'
    , persistent: true
    , aggregateKey: 'alarm-thresholds'
  };
}

module.exports = thresholdNotice;
