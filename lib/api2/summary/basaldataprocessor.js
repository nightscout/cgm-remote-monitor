const dataProcessor = {};

const DAY = 24 * 60 * 60 * 1000;

// The profile's basal schedule is read in the server's local time, as
// before. A local day is 23, 24 or 25 hours long, so the next start of a
// schedule time is found by calendar date (the Date constructor normalises a
// day past the end of the month and a time a DST change skips), never by
// adding 24 hours: across a fall-back change that addition lands an hour
// short of the next midnight, and the search returned the same instant again
// and again. The answer is always after `mills`; NaN when the schedule time
// or `mills` cannot be read.
function _hhmmAfter (hhmm, mills) {
  if (typeof hhmm !== 'string' || !Number.isFinite(mills)) return NaN;
  var hours = parseInt(hhmm.substr(0, 2), 10);
  var minutes = parseInt(hhmm.substr(3, 5), 10);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return NaN;
  var date = new Date(mills);
  for (var days = 0; days <= 2; days++) {
    var candidate = new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, hours, minutes).getTime();
    if (candidate > mills) return candidate;
  }
  return NaN;
}

// A profile gap filled with schedule segments is at most a few days long
// (the treatment window, clamped in processTempBasals). A schedule start
// that does not move forward, or more segments than the window can hold,
// ends that one gap's computation with this error; the summary continues.
class ScheduleWindowError extends RangeError {
  constructor (message) {
    super(message);
    this.name = 'ScheduleWindowError';
  }
}

// Outputs temp basal objects describing the profile temps for the duration
function _profileBasalsInWindow (basals, start, end) {
  if (!Array.isArray(basals) || basals.length === 0) {
    return [];
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return [];
  }

  // Each schedule entry starts at most once per local day; two spare days
  // cover the partial days at either end.
  var maxSegments = basals.length * (Math.ceil((end - start) / DAY) + 2) + 1;

  var i;
  var out = [];

  function nextProfileBasal () {
    i = (i + 1) % basals.length;
    var lastStart = out[out.length - 1].start;
    var start = _hhmmAfter(basals[i] && basals[i]['time'], lastStart);
    if (!(start > lastStart)) {
      throw new ScheduleWindowError('profile basal schedule did not advance');
    }
    return {
      start: start
      , absolute: parseFloat(basals[i]['value'])
      , profile: 1
     };
  }

  i = 0;
  var startHHMM = new Date(start).toTimeString().substr(0, 5);
  while (i < basals.length - 1 && basals[i + 1] && basals[i + 1]['time'] <= startHHMM) {
    i++;
  }
  out.push({
    start: start
    , absolute: parseFloat(basals[i] && basals[i]['value'])
  , });

  var next = nextProfileBasal();
  while (next.start < end) {
    if (out.length >= maxSegments) {
      throw new ScheduleWindowError('profile basal window exceeded ' + maxSegments + ' segments');
    }
    out.push(next);
    next = nextProfileBasal();
  }

  return out;
}

dataProcessor.filterSameAbsTemps = function filterSameAbsTemps (tempdata) {

  var out = [];
  var j = 0;

  for (let i = 0; i < tempdata.length; i++) {
    const temp = tempdata[i];

    if (i == tempdata.length - 1) {
      // If last was merged, skip
      if (j != i) {
        out.push(temp);
      }
      break;
    }

    const nextTemp = tempdata[i + 1];

    if (temp.duration && (temp.start + temp.duration) >= nextTemp.start) {
      if (temp.absolute == nextTemp.absolute) {
        // Merge and skip next
        temp.duration = nextTemp.start - temp.start + nextTemp.duration;
        i += 1;
        j = i;
      } else {
        // Adjust duration
        temp.duration = nextTemp.start - temp.start;
      }
    }
    out.push(temp);
  }
  return out;
}

// A stored duration in minutes, as milliseconds. A missing, negative or
// unreadable duration is no duration: a negative one used to open a profile
// gap reaching back months or years.
function durationMillis (minutes) {
  if (minutes === undefined || minutes === null) return 0;
  if (typeof minutes !== 'number' && typeof minutes !== 'string') return 0;
  var parsed = parseInt(minutes, 10) * 60 * 1000;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

dataProcessor.processTempBasals = function processTempBasals (profile, tempBasals, dataCap) {
  var profileBasals = profile.basal;
  var now = Date.now();
  var temps = tempBasals.map(function(temp) {
    return {
      start: new Date(temp['created_at']).getTime()
      , duration: durationMillis(temp['duration'])
      , absolute: temp['absolute'] === undefined ? 0 : parseFloat(temp['absolute'])
    };
  }).concat([
    { start: now - DAY, duration: 0 }
    , { start: now, duration: 0}
    ]).sort(function(a, b) {
    return a.start - b.start;
  });

  // Profile gaps are filled only where they can reach the answer: from three
  // days before the summary's window (wider than the 2.5-day treatment load,
  // so a gap from loaded data is never cut) to a day after now (a record
  // dated in the future no longer opens a gap of years).
  var earliest = Number.isFinite(dataCap) ? Math.min(dataCap, now) - 3 * DAY : now - 4 * DAY;
  var latest = now + DAY;

  var out = [];
  temps.forEach(function(temp) {
    var last = out[out.length - 1];
    if (last && last.duration !== undefined && last.start + last.duration < temp.start) {
      var gapStart = Math.max(last.start + last.duration, earliest);
      var gapEnd = Math.min(temp.start, latest);
      try {
        var filled = _profileBasalsInWindow(profileBasals, gapStart, gapEnd);
        for (var k = 0; k < filled.length; k++) out.push(filled[k]);
      } catch (err) {
        if (!(err instanceof ScheduleWindowError)) throw err;
        console.warn('Summary: profile basal gap left unfilled:', err.message);
      }
    }
    if (temp.duration) out.push(temp);
  });

  var o2 = out;
  var prevLength = 1;
  var newLength = 0;

  while (prevLength != newLength) {
    prevLength = o2.length;
    o2 = dataProcessor.filterSameAbsTemps(o2);
    newLength = o2.length;
  }

  var o3 = [];
 
  // Return temps from last hours
  for (var i = 0; i < o2.length; i++) {
    if ((o2[i].start + o2[i].duration) > dataCap) o3.push(o2[i]);
  }

  // Convert durations to seconds

  for (i = 0; i < o3.length; i++) {
    o3[i].duration = o3[i].duration / 1000;
  }

  return o3;
}

dataProcessor._hhmmAfter = _hhmmAfter;
dataProcessor._profileBasalsInWindow = _profileBasalsInWindow;
dataProcessor.ScheduleWindowError = ScheduleWindowError;

module.exports = dataProcessor;
