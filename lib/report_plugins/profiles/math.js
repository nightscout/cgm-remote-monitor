'use strict';

// Shared, pure helpers for the profiles report view. Keeping them out of the
// .svelte files makes them easy to unit test and keeps the components focused
// on layout (REPORTS-concept_DE.md, Abschnitt 4.2).

function toHours (entry) {
  if (typeof entry.timeAsSeconds === 'number') return entry.timeAsSeconds / 3600;
  const parts = String(entry.time).split(':');
  return (Number(parts[0]) || 0) + (Number(parts[1]) || 0) / 60;
}

// high (optional): second array paired by index (target BG), stored as v2
function basalSteps (basal, high) {
  const steps = basal.map(function (e, i) {
    const st = {h: toHours(e), v: Number(e.value) || 0};
    if (high) st.v2 = high[i] ? Number(high[i].value) || 0 : st.v;
    return st;
  }).sort(function (a, b) {
    return a.h - b.h;
  });
  steps.forEach(function (st, i) { st.i = i; }); // i = row index in the value table
  if (steps[0] && steps[0].h > 0) steps.unshift({h: 0, v: steps[0].v, v2: steps[0].v2, i: 0, syn: true});
  return steps;
}

function totalDailyBasal (basal) {
  if (!basal || !basal.length) return 0;
  const steps = basalSteps(basal);
  return steps.reduce(function (sum, s, i) {
    const end = i + 1 < steps.length ? steps[i + 1].h : 24;
    return sum + s.v * (end - s.h);
  }, 0);
}

// Compact table rows: {time, to, value}; for two arrays (target low/high) the
// value is "low – high".
function rangeRows (array, array2, decimals, fixed) {
  if (!array || !array.length) return [];
  const fmt = function (v) {
    return typeof decimals === 'number' && isFinite(Number(v)) ? fixed(Number(v), decimals) : v;
  };
  const sorted = array.map(function (e, i) {
    return {
      h: toHours(e),
      time: e.time,
      value: array2 && array2[i] ? fmt(e.value) + ' – ' + fmt(array2[i].value) : fmt(e.value)
    };
  }).sort(function (a, b) {
    return a.h - b.h;
  });
  return sorted.map(function (r, i) {
    const next = sorted[i + 1];
    const to = next ? next.time : '24:00';
    return {idx: i, time: r.time, to: to, value: r.value};
  });
}

module.exports = {basalSteps: basalSteps, totalDailyBasal: totalDailyBasal, rangeRows: rangeRows};
