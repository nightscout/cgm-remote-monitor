'use strict';

var toTimeString = require('./time-utils').toTimeString;

// The clock texts the server reads (lib/server/clinical-fields.js).
var CLOCK = /^([01]?\d|2[0-3]):([0-5]?\d)(?::[0-5]?\d|)$/;

// Minutes from midnight: readable text decides, then timeAsSeconds, as on the server.
function startOf (row) {
  var text = typeof row.time === 'string' && CLOCK.exec(row.time.trim());
  var minutes = text ? text[1] * 60 + Number(text[2]) : parseFloat(row.timeAsSeconds) / 60;
  return Number.isInteger(minutes) && minutes >= 0 && minutes < 1440 ? minutes : NaN;
}

// The starts to offer for each row: the half hours after the row above and the row's
// own time. A row that is not later than the one above moves to the first half hour
// offered. `fits` is false when such a row has none left.
function layoutStarts (rows) {
  var above = 0;
  var fits = true;
  var starts = rows.map(function eachRow (row, i) {
    if (i === 0) {
      above = startOf(row) || 0;
      return [0];
    }
    var own = startOf(row);
    var offered = [];
    for (var t = 30; t < 1440; t += 30) {
      if (t > above) offered.push(t);
    }
    if (own <= above) {
      if (offered.length) own = offered[0];
      else fits = false;
    } else if (!isNaN(own) && offered.indexOf(own) === -1) {
      offered.push(own);
      offered.sort(function (a, b) { return a - b; });
    }
    if (!isNaN(own)) {
      row.time = toTimeString(own);
      above = Math.max(above, own);
    }
    return offered;
  });
  return { starts: starts, fits: fits };
}

function addRangeStop (arr, atIndex) {
  var pos = parseInt(atIndex, 10);
  if (isNaN(pos) || pos < 0) pos = 0;
  if (pos > arr.length) pos = arr.length;
  arr.splice(pos, 0, { time: '00:00', value: 0 });
  return arr;
}

function removeRangeStop (arr, atIndex) {
  if (arr.length <= 1) return arr;
  var pos = parseInt(atIndex, 10);
  if (isNaN(pos) || pos < 0 || pos >= arr.length) return arr;
  arr.splice(pos, 1);
  arr[0].time = '00:00';
  return arr;
}

function addTargetStop (lowArr, highArr, atIndex) {
  addRangeStop(lowArr, atIndex);
  addRangeStop(highArr, atIndex);
  return { target_low: lowArr, target_high: highArr };
}

function removeTargetStop (lowArr, highArr, atIndex) {
  removeRangeStop(lowArr, atIndex);
  removeRangeStop(highArr, atIndex);
  return { target_low: lowArr, target_high: highArr };
}

module.exports = {
  layoutStarts: layoutStarts,
  addRangeStop: addRangeStop,
  removeRangeStop: removeRangeStop,
  addTargetStop: addTargetStop,
  removeTargetStop: removeTargetStop
};
