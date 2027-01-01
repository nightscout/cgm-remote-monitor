'use strict';

// Glucose reading dot sizes on the responsive dashboard (THEME immersive or
// reserved). THEME=2014 keeps its own width-step sizes in renderer.js.
//
// A dot's diameter follows the spacing between readings ("pitch": chart
// pixels per sampling interval at the current width and focus range), so the
// dots keep the same look relative to their neighbours on any screen.
//
//   diameter = clamp(MIN + SLOPE x (pitch - PITCH_AT_MIN), MIN, MAX)
//
// Calibration (maintainer, 2026-12-16, scaling the earlier width-step dots in
// a live browser): 1.5x "looks nice", 1.68x "reads easily", 2-3x "slightly
// too chunky". MIN and MAX hold the calibrated points: phone 3 h (pitch
// 10 px, 6-6.7 px), desktop 24 h (pitch 4.5 px, 6.4-7.2 px) and desktop 3 h
// (pitch 36 px, 12-13.4 px). The phone and desktop-24 h points need a flat
// floor up to pitch 10, which a line through the origin cannot give without
// shrinking desktop 6 h below its earlier size; hence the offset.
//
// Below that floor, where neighbouring dots overlap into a band (maintainer
// decision, 2026-12-16), the dot tapers so dense views stay readable:
//
//   pitch >= MERGE_START (4.5 px)        the formula above (6.5 px at most)
//   MERGE_END < pitch < MERGE_START      linear from 6.5 px down to MERGED_MIN
//   pitch <= MERGE_END (2.5 px)          MERGED_MIN (4.5 px)
//
// Desktop 24 h (pitch 4.5 px) keeps 6.5 px; phone 12 h and 24 h and tablet
// 24 h (pitch 2.5 px and under) get 4.5 px.
var DOT = {
  min: 6.5 // px diameter: smallest dot while readings are 4.5-10 px apart
  , mergeStart: 4.5 // px between readings below which dots taper
  , mergeEnd: 2.5 // px between readings at and below which dots are mergedMin
  , mergedMin: 4.5 // px diameter: smallest dot, where readings merge into a band
  , max: 13 // px diameter: largest dot
  , pitchAtMin: 10 // px between readings where growth starts
  , slope: 0.3 // px of diameter per px of spacing above pitchAtMin
  , bothFraction: 0.6 // READINGS=both: dots at 0.6 of the diameter (0.36 of the area) leave the line visible between them
  , lineRadius: 1.3 // READINGS=line: small marks, hidden at rest where the line connects them
  , latestMargin: 1.5 // px of radius added to the latest reading, so it stays the largest dot
  , latestMinRadius: 4.5 // the latest reading is never smaller than before
  , ringGap: 2.5 // px from a dot's edge to the centre of its urgent ring
  , ringMinRadius: 2
};

var FIVE_MINUTES = 5 * 60 * 1000;
var THREE_HOURS = 3 * 60 * 60 * 1000;

// The median interval between consecutive valid sensor readings, counting only
// intervals of at most five minutes, as the glucose line does
// (lib/client/glucose-trace.js); five minutes when there are none.
function samplingInterval (entries) {
  var mills = (entries || []).filter(function (d) {
    return d && d.type === 'sgv' && Number.isFinite(d.mills) && Number.isFinite(d.mgdl) &&
      d.mgdl >= 39 && d.color !== 'transparent';
  }).map(function (d) { return d.mills; }).sort(function (a, b) { return a - b; });
  var intervals = [];
  for (var i = 1; i < mills.length; i++) {
    var interval = mills[i] - mills[i - 1];
    if (interval > 0 && interval <= FIVE_MINUTES) intervals.push(interval);
  }
  intervals.sort(function (a, b) { return a - b; });
  return intervals.length ? intervals[Math.floor((intervals.length - 1) / 2)] : FIVE_MINUTES;
}

function pitch (opts) {
  var range = opts.focusRangeMS > 0 ? opts.focusRangeMS : THREE_HOURS;
  var interval = opts.intervalMS > 0 ? opts.intervalMS : FIVE_MINUTES;
  return Math.max(0, opts.width || 0) * interval / range;
}

function diameter (pitchPx) {
  if (pitchPx <= DOT.mergeEnd) return DOT.mergedMin;
  if (pitchPx < DOT.mergeStart) {
    var t = (pitchPx - DOT.mergeEnd) / (DOT.mergeStart - DOT.mergeEnd);
    return DOT.mergedMin + t * (DOT.min - DOT.mergedMin);
  }
  return Math.min(DOT.max, Math.max(DOT.min, DOT.min + DOT.slope * (pitchPx - DOT.pitchAtMin)));
}

// Radius of a full dot at this spacing, whatever READINGS says.
function fullRadius (opts) {
  return diameter(pitch(opts)) / 2;
}

// Radius of an ordinary reading under READINGS dots, line or both.
function radius (opts) {
  if (opts.readings === 'line') return DOT.lineRadius;
  var full = fullRadius(opts);
  return opts.readings === 'both' ? full * DOT.bothFraction : full;
}

// The latest reading: the full dot plus a margin, under every READINGS mode.
function latestRadius (opts) {
  return Math.max(DOT.latestMinRadius, fullRadius(opts) + DOT.latestMargin);
}

// The urgent ring sits outside the dot it marks.
function ringRadius (dotRadius) {
  return Math.max(DOT.ringMinRadius, dotRadius) + DOT.ringGap;
}

module.exports = {
  DOT: DOT
  , samplingInterval: samplingInterval
  , pitch: pitch
  , diameter: diameter
  , radius: radius
  , latestRadius: latestRadius
  , ringRadius: ringRadius
};
