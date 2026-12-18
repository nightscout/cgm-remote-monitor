'use strict';

// Only structured delivery evidence changes coverage. Never infer an outage
// from silence, note text, a requested temp basal or a change of profile.
const stopping = new Set(['occlusion', 'no_insulin', 'no_delivery', 'auto_off']);

function evidence (row) {
  if (!row || row.isValid === false || !Number.isFinite(row.mills)) return;
  const {mills: at, tidepool: source, basalDelivery: marker, eventType} = row;
  let stream;
  if (marker?.version === 1 && typeof marker.stream === 'string' && marker.stream.trim()) {
    stream = 'v1:' + marker.stream;
    if (eventType === 'Note' && ['interrupted', 'resumed'].includes(marker.state)) {
      return {at, stream, state: marker.state};
    }
    if (marker.state !== 'observed') return;
  } else if (source) {
    stream = 'tidepool:' + (source.deviceId || '');
    if (eventType === 'Note' && source.type === 'deviceEvent' &&
        source.subType === 'alarm' && stopping.has(source.alarmType)) {
      return {at, stream, state: 'interrupted'};
    }
    const suspension = source.type === 'deviceEvent' && source.subType === 'status' &&
      source.status === 'suspended' && row.absolute === 0;
    if (source.type !== 'basal' && !suspension) return;
  } else return;

  if (eventType !== 'Temp Basal' || !Number.isFinite(row.absolute) || row.absolute < 0 ||
      !Number.isFinite(row.duration) || row.duration <= 0) return;
  const end = at + Math.round(row.duration * 60000);
  if (Number.isSafeInteger(end) && end > at) return {at, stream, rate: row.absolute, end};
}

// Half-open gaps for one source. Order within a timestamp is immaterial.
// A measured zero covers only its own duration. It does not imply a restart.
function appendGaps (events, gaps) {
  let pending = null;
  function close (at) {
    if (pending !== null && pending < at) gaps.push({start: pending, end: at});
    pending = null;
  }
  events.sort((a, b) => a.at - b.at);
  for (let i = 0; i < events.length;) {
    const at = events[i].at;
    let alarm = false, resume = false, zeroEnd = at;
    while (i < events.length && events[i].at === at) {
      const event = events[i++];
      if (event.state === 'interrupted') alarm = true;
      if (event.state === 'resumed' || event.rate > 0) resume = true;
      if (event.rate === 0) zeroEnd = Math.max(zeroEnd, event.end);
    }
    if (alarm) {
      close(at);
      pending = at;
    }
    if (pending === null) continue;
    if (resume && zeroEnd > at) {
      close(at);
      pending = at; // Conflicting observations cannot establish delivery.
    } else if (resume) close(at);
    else if (zeroEnd > at) {
      const coveredUntil = Math.max(pending, zeroEnd);
      close(at);
      pending = coveredUntil;
    }
  }
  close(Infinity);
}

function coverage (treatments) {
  const streams = new Map(), intervals = [], gaps = [];
  (treatments || []).forEach(row => {
    const event = evidence(row);
    if (!event) return;
    if (!streams.has(event.stream)) streams.set(event.stream, []);
    streams.get(event.stream).push(event);
  });
  streams.forEach(events => {
    if (events.some(event => event.state === 'interrupted')) appendGaps(events, intervals);
  });
  // A different pump cannot resolve an outstanding interruption.
  intervals.sort((a, b) => a.start - b.start).forEach(gap => {
    const last = gaps[gaps.length - 1];
    if (last && last.end >= gap.start) last.end = Math.max(last.end, gap.end);
    else gaps.push(gap);
  });

  function unknown (time) {
    return gaps.some(gap => gap.start <= time && time < gap.end);
  }

  // End the previous step at the exact start of the gap and restart from
  // the rate in effect at its end, even if both fall between samples.
  function mask (points) {
    if (!gaps.length || !points.length) return points;
    const result = [];
    let i = 0;
    for (let j = 0; j < gaps.length; j++) {
      const {start, end} = gaps[j];
      if (end <= points[0].d) continue;
      if (start > points[points.length - 1].d) break;
      while (i < points.length && points[i].d < start) result.push(points[i++]);
      if (i) result.push({d: start, b: points[i - 1].b});
      result.push({d: start, b: null});
      while (i < points.length && points[i].d < end) i++;
      if (i < points.length && points[i].d > end) result.push({d: end, b: points[i - 1].b});
    }
    return result.concat(points.slice(i));
  }

  return {gaps, unknown, mask};
}

module.exports = coverage;
