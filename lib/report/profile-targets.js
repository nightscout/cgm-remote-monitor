'use strict';

const units = require('../units')();

function schedule (rows, source, display) {
  if (!Array.isArray(rows) || rows[0]?.timeAsSeconds !== 0) return;
  if (rows.some((row, index) => !Number.isInteger(row?.timeAsSeconds) || row.timeAsSeconds >= 86400 ||
    (index && row.timeAsSeconds <= rows[index - 1].timeAsSeconds))) return;
  return rows.map(row => {
    const n = typeof row.value === 'string' || typeof row.value === 'number' ? Number(row.value) : NaN;
    const mmol = source.startsWith('mmol');
    const target = mmol === (display === 'mmol') ? n : mmol ? units.mmolToMgdl(n) : Number(units.mgdlToMMOL(n));
    return {second: row.timeAsSeconds, target};
  });
}

function value (rows, second) {
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i].second <= second) return rows[i].target;
}

// Resolve profile changes once per interval. Neither temporary targets nor
// overrides alter the underlying scheduled range shown here.
module.exports = function profileTargets (model, day, end, display) {
  if (!model.hasData()) return [];
  const start = +day;
  const cuts = new Set([start, end]);
  function cut (at) {
    if (at > start && at < end) cuts.add(at);
  }
  model.data.forEach(record => cut(record.mills));
  model.profiletreatments.forEach(t => {
    cut(+t.mills);
    if (+t.duration > 0) cut(+t.mills + t.duration * 60000);
  });
  const times = Array.from(cuts).sort((a, b) => a - b);
  const bands = [];
  for (let i = 1; i < times.length; i++) {
    const from = times[i - 1], to = times[i];
    const record = model.profileFromTime(from);
    if (!(record.mills <= from)) continue;
    const active = model.activeProfileTreatmentToTime(from);
    const p = model.getCurrentProfile(from);
    const source = String(p.units || record.units || '').toLowerCase();
    if (!['mg/dl', 'mmol', 'mmol/l'].includes(source)) continue;
    const shift = active?.CircadianPercentageProfile ? Number(active.timeshift || 0)
      : model.aapsSwitchAdjustment(active)?.timeshiftHours || 0;
    const low = schedule(p.target_low, source, display), high = schedule(p.target_high, source, display);
    if (!low || !high) continue;
    // Apply the historical zone, including Loop's fixed offsets. Walk actual
    // minutes so a DST fold repeats its local schedule and a gap skips it.
    const zone = model.createInstance([{defaultProfile: 'target', store: {target: {timezone: typeof p.timezone === 'string' ? p.timezone : null}}}]);
    const local = zone.applyTimezone(day.clone().add(from - start, 'ms'));
    for (let at = from; at < to; ) {
      const next = Math.min(to, (Math.floor(at / 60000) + 1) * 60000);
      const second = ((local.hours() - shift + 48) % 24 * 60 + local.minutes()) * 60;
      const bottom = value(low, second), top = value(high, second);
      if (bottom > 0 && top >= bottom && Number.isFinite(top)) {
        const last = bands[bands.length - 1];
        if (last && last.end === at && last.low === bottom && last.high === top) last.end = next;
        else bands.push({start: at, end: next, low: bottom, high: top});
      }
      local.add(next - at, 'ms');
      at = next;
    }
  }
  return bands;
};
