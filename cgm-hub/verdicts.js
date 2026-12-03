/* CGM Hub: honest verdicts for ICR / ISF checks (Explore, Insights).
 * Pure functions, no DOM: events in mg/dL, same shape as CGMHubExplore.events():
 *   { t, kind: 'meal'|'mealcorr'|'corr'|'food'|'treat', pre, carbs, units, icrSet, isfSet,
 *     at: {1,2,3,4}, end, endBg, nadir, lowIn, cutBy, cutTreat, stacked }
 * Rules (see PR): count low-interrupted events instead of dropping them, keep ICR and ISF
 * questions clean, split timing problems from dose problems, need 3+ clean events for "fits",
 * and judge each time-of-day block on its own. */
(function (root) {
  'use strict';
  const MG = 18.0182;
  const T = {
    low: 4.0 * MG,          // a low
    nearLow: 4.2 * MG,      // close enough to count as low-interrupted
    icrLo: 4.5 * MG,        // ICR events must start in range: 4.5–9.0
    icrHi: 9.0 * MG,
    dip: 2.0 * MG,          // "early dip" size at 1–2 h
    reboundBand: 1.0 * MG,  // back within this of the start by 3–4 h = rebound
    fitBand: 2.0 * MG,      // outcome within ±2.0 of start = fits
    lowShare: 0.25,         // 25%+ low-interrupted = too strong, never "fits"
    minClean: 3,            // fewer clean events = "not enough data"
    doseTol: 0.10,          // dose within ±10% (+ 0.5 u rounding) of carbs / ICR
    iobWindow: 4 * 3600e3,  // any rapid dose this long before = overlapping insulin
  };
  const median = (a) => { a = a.filter((x) => x != null && isFinite(x)); if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const BLOCKS = [['overnight', 'Overnight', 0, 6], ['morning', 'Morning', 6, 11], ['midday', 'Midday', 11, 16], ['evening', 'Evening', 16, 22], ['late', 'Late evening', 22, 24]];
  const blockOf = (t) => { const h = new Date(t).getHours(); return (BLOCKS.find((b) => h >= b[2] && h < b[3]) || BLOCKS[0])[0]; };

  // ---- per-event outcome (rules 1 + 2) ----
  function outcome (e) {
    const pts = [e.pre].concat([1, 2, 3, 4].map((h) => (e.at[h] != null ? e.at[h] : null)), [e.endBg]).filter((x) => x != null);
    const nadir = e.nadir != null ? Math.min(e.nadir, ...pts) : Math.min(...pts);
    const lowInterrupted = !!(e.lowIn || nadir <= T.nearLow || e.cutTreat);
    const final = e.at[4] != null ? e.at[4] : e.endBg; // never drop a cut-short event
    const delta = final != null ? final - e.pre : null;
    const early = Math.min(e.at[1] != null ? e.at[1] - e.pre : 0, e.at[2] != null ? e.at[2] - e.pre : 0);
    const late = e.at[4] != null ? e.at[4] - e.pre : e.at[3] != null ? e.at[3] - e.pre : null;
    const rebound = !lowInterrupted && early <= -T.dip && late != null && late >= -T.reboundBand;
    return { nadir, lowInterrupted, delta, rebound, final };
  }

  // stacked = another rapid dose in the 4 h before (rule 4, also used for ICR)
  function markStacked (list) {
    const doses = list.filter((e) => e.units > 0).map((e) => e.t);
    for (const e of list) e.stacked = e.stacked != null ? e.stacked : doses.some((t) => t < e.t && e.t - t < T.iobWindow);
    return list;
  }

  // ---- ICR (rule 3, 5, 6) ----
  function icrVerdict (all, opts) {
    opts = opts || {};
    const lo = opts.lo != null ? opts.lo : T.icrLo, hi = opts.hi != null ? opts.hi : T.icrHi;
    const meals = all.filter((e) => e.kind === 'meal' || e.kind === 'mealcorr');
    const rows = meals.map((e) => {
      const o = outcome(e);
      const why = [];
      if (e.kind !== 'meal') why.push('had a correction in it');
      if (!(e.pre >= lo && e.pre <= hi)) why.push('started at ' + (e.pre / MG).toFixed(1) + ' (outside 4.5–9.0)');
      if (!e.icrSet) why.push('no carb ratio on record then');
      if (e.stacked) why.push('insulin from an earlier dose still working');
      let dose = null;
      if (e.icrSet && e.carbs > 0) {
        const want = e.carbs / e.icrSet;
        dose = { want, got: e.units, extra: e.units > want * (1 + T.doseTol) + 0.5, short: e.units < want * (1 - T.doseTol) - 0.5 };
        if (dose.extra) why.push('dose ' + e.units + ' u vs ' + want.toFixed(1) + ' u for the carbs (extra insulin)');
      }
      return { e, o, dose, clean: !why.length, why };
    });
    const clean = rows.filter((r) => r.clean);
    const verdict = judge(clean, 'icr');
    // the wider picture: every lunch, whatever it started at, so lows never disappear
    const allLows = rows.filter((r) => r.o.lowInterrupted);
    const lowsExplained = allLows.map((r) => r.why.length ? r.why.join('; ') : 'clean event: points at the ratio itself');
    return { rows, clean, verdict, wider: { n: rows.length, lows: allLows.length, share: rows.length ? allLows.length / rows.length : 0, lowsExplained } };
  }

  // ---- ISF (rule 4) ----
  function isfVerdict (all) {
    const rows = all.filter((e) => e.kind === 'corr').map((e) => {
      const o = outcome(e);
      const why = [];
      if (e.carbs > 0) why.push('had carbs');
      if (e.stacked) why.push('insulin from an earlier dose still working');
      if (!e.isfSet) why.push('no ISF on record then');
      if (!(e.units > 0)) why.push('no insulin');
      const ranH = e.endH != null ? e.endH : [4, 3, 2, 1].find((h) => e.at[h] != null) || 0;
      const cutByFood = e.cutBy && !e.cutTreat;
      if (ranH < 2 && !o.lowInterrupted) why.push('stopped after ' + ranH.toFixed(1) + ' h');
      if (cutByFood && ranH < 2) why.push('food or another dose came too soon');
      // drop per unit: the lowest point before anything else happened (a low counts, it's the answer)
      const perU = e.units > 0 ? (e.pre - o.nadir) / e.units : null;
      return { e, o, perU, clean: !why.length, why };
    });
    const clean = rows.filter((r) => r.clean);
    const v = judge(clean, 'isf');
    const per = median(clean.map((r) => r.perU)), set = median(clean.map((r) => r.e.isfSet));
    if (clean.length && clean.length < T.minClean && per != null && set) {
      const ratio = per / set;
      if (ratio > 1.25 || ratio < 0.75) { v.cls = 'warn'; v.text = 'Early hint (only ' + clean.length + ' of ' + T.minClean + ' clean corrections): 1 u drops you about ' + (per / MG).toFixed(1) + ', your setting says ' + (set / MG).toFixed(1) + '. Corrections look ' + (ratio > 1 ? 'stronger' : 'weaker') + ' than the setting expects.'; }
      return { rows, clean, verdict: v, perU: per, isf: set };
    }
    if (v.cls !== 'none' && per != null && set) {
      const ratio = per / set;
      if (v.cls === 'warn' || ratio > 1.25) { v.cls = 'warn'; v.text = '1 u really drops you ' + (per / MG).toFixed(1) + ' (setting says ' + (set / MG).toFixed(1) + '). Corrections look too strong here: a bigger ISF number would mean less insulin.'; }
      else if (ratio < 0.75) { v.cls = 'warn'; v.text = '1 u only drops you ' + (per / MG).toFixed(1) + ' (setting says ' + (set / MG).toFixed(1) + '). Corrections look too weak here.'; }
      else v.text = '1 u drops you ' + (per / MG).toFixed(1) + ', close to your setting of ' + (set / MG).toFixed(1) + '. ' + v.text;
    }
    return { rows, clean, verdict: v, perU: per, isf: set };
  }

  // shared verdict (rules 1, 5, 6): lows first, then timing, then size
  function judge (clean, what) {
    const n = clean.length;
    if (n < T.minClean) {
      const l = clean.filter((r) => r.o.lowInterrupted);
      return { cls: l.length ? 'warn' : 'none', text: 'Not enough clean data yet (' + n + ' of ' + T.minClean + ' clean events needed)' + (l.length ? ', but ' + l.length + ' of them already dipped to ' + l.map((r) => (r.o.nadir / MG).toFixed(1)).join(', ') + '.' : '.') };
    }
    const lows = clean.filter((r) => r.o.lowInterrupted).length;
    if (lows / n >= T.lowShare) return { cls: 'warn', text: lows + ' of ' + n + ' went low or near-low (≤ 4.2) or needed sugar. ' + (what === 'icr' ? 'The carb ratio may be too strong here: a bigger ICR number would mean less insulin.' : '') };
    const reb = clean.filter((r) => r.o.rebound).length;
    if (reb / n >= 0.5) return { cls: 'tip', text: 'Early dip, then back up by 3–4 h on ' + reb + ' of ' + n + '. That’s timing, not the ratio: the insulin peaks before the food. Try a shorter pre-bolus, or split the dose for fatty / high-protein meals.' };
    const d = median(clean.map((r) => r.o.delta));
    if (d == null) return { cls: 'none', text: 'Not enough readings after these events.' };
    if (d > T.fitBand) return { cls: 'warn', text: 'Typically ends ' + (d / MG).toFixed(1) + ' above where it started. ' + (what === 'icr' ? 'The carb ratio may be too weak here.' : '') };
    if (d < -T.fitBand) return { cls: 'warn', text: 'Typically ends ' + (-d / MG).toFixed(1) + ' below where it started. ' + (what === 'icr' ? 'The carb ratio may be a bit strong here.' : '') };
    return { cls: 'ok', text: 'Ends within ' + (T.fitBand / MG).toFixed(1) + ' of the start on clean events, with no lows. ' + (what === 'icr' ? 'The carb ratio fits.' : '') };
  }

  // rule 7: one verdict per time-of-day block
  function byBlock (all, fn) {
    const out = [];
    for (const [k, label] of BLOCKS) { const l = all.filter((e) => blockOf(e.t) === k); if (l.length) out.push(Object.assign({ block: k, label }, fn(l))); }
    return out;
  }

  const api = { T, BLOCKS, blockOf, outcome, markStacked, icrVerdict, isfVerdict, judge, byBlock, MG };
  if (typeof module !== 'undefined') module.exports = api; else root.CGMHubVerdicts = api;
})(typeof window !== 'undefined' ? window : this);
