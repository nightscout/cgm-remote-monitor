/* CGM Hub: 🔎 Explore. Pick the kind of event (corrections only, meals, a meal with a correction,
 * low treatments), which meal, where you started, and a time span, and see what really happened:
 * all the curves on one chart, the typical change at 1/2/3/4 h, how often you went low, and for
 * corrections, how far 1 unit actually dropped you vs your ISF. Each event only counts until the
 * next food or dose. Can split before / after a settings change from 📜 Settings history. */
(function () {
  'use strict';
  const C = window.CGMHubCore;
  if (!C) return;
  const { $, el, sv, MIN, HOUR, DAY } = C;
  const TREAT = /\b(low|hypo)\b|jelly ?beans?|juice|glucose|dex(tro)?|skittles|gummies|smarties|rockets|candy|sugar tabs?|gatorade|g ?perform/i;
  const median = (a) => { a = a.filter((x) => x != null && isFinite(x)); if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const amt = (mg) => (C.mmol() ? (mg / C.MGDL_PER_MMOL).toFixed(1) : String(Math.round(mg)));
  const signed = (mg) => (mg == null ? '–' : (mg >= 0 ? '+' : '−') + amt(Math.abs(mg)));
  const HOURS = [1, 2, 3, 4];

  // every filter group is multi-select; an empty group means "any"
  const KIND = [['corr', '💧 Correction only'], ['mealcorr', '🍽️💧 Meal + correction'], ['meal', '🍽️ Meal (no correction)'], ['food', '🍪 Food, no insulin'], ['treat', '🍬 Low treatment']];
  const SLOT = [['breakfast', 'Breakfast'], ['lunch', 'Lunch'], ['dinner', 'Dinner'], ['snack', 'Snack']];
  const TOD = [['night', '🌙 Overnight 0–6'], ['morning', '🌅 Morning 6–11'], ['afternoon', '☀️ Afternoon 11–17'], ['evening', '🌆 Evening 17–22'], ['late', '🌃 Late 22–24']];
  const START = [['low', '⬇️ Low'], ['in', '✅ In range'], ['high', '⬆️ High']];
  const AFTER = [['low', 'Went low'], ['high', 'Went high'], ['in', 'Stayed in range']];
  const F0 = () => ({ kind: [], slot: [], tod: [], start: [], after: [] });
  const PRESETS = [
    { key: 'corr', label: '💧 Corrections only', f: { kind: ['corr'] }, tip: 'Insulin with no food. Shows how far 1 unit really drops you: the best check of your ISF.' },
    { key: 'mealcorr', label: '🍽️💧 Meal + correction', f: { kind: ['mealcorr'] }, tip: 'Meals where you started high, so the dose had a correction in it.' },
    { key: 'lunchin', label: '🥪 Lunch, starting in range', f: { kind: ['meal'], slot: ['lunch'], start: ['in'] }, tip: 'Starting in range takes the correction out of it: what’s left is how well your carb ratio fits lunch.' },
    { key: 'mealin', label: '🍽️ Any meal, starting in range', f: { kind: ['meal'], start: ['in'] }, tip: 'Carb-ratio check for all meals.' },
    { key: 'lows', label: '⬇️ Anything that went low', f: { after: ['low'] }, tip: 'Every dose or meal that was followed by a low, so you can look for what they have in common.' },
    { key: 'treat', label: '🍬 Low treatments', f: { kind: ['treat'] }, tip: 'How fast and how far your low treatments bring you up.' },
  ];
  const QUICK = [
    { key: 'isf', label: '💧 My ISF', sub: 'corrections only', f: { kind: ['corr'] }, ask: [['What time of day?', 'tod', TOD]], tip: 'Insulin with no food, so you can see how far 1 unit really drops you. Pick a time of day to check that part of your ISF.' },
    { key: 'icr', label: '🍞 My carb ratio', sub: 'just food + its bolus', f: { kind: ['meal'], start: ['in'] }, ask: [['Which meal?', 'slot', SLOT]], tip: 'Meals with a normal bolus and no correction mixed in. Ending near where you started means your ratio fits.' },
    { key: 'lows', label: '⬇️ My lows', sub: 'what went low', f: { after: ['low'] }, ask: [['What time of day?', 'tod', TOD]], tip: 'Every dose or meal that was followed by a low. Look for what they have in common.' },
    { key: 'treat', label: '🍬 Low treats', sub: 'how fast they work', f: { kind: ['treat'] }, ask: [], tip: 'How fast and how far your low treatments bring you up.' },
  ];
  const st = { f: Object.assign(F0(), QUICK[0].f), preset: '', quick: 'isf', days: 30, split: '' };
  // what kind of question the current filters ask (for the plain-language read and the columns)
  function mode () {
    const k = st.f.kind;
    const type = k.length === 1 && k[0] === 'corr' ? 'corr' : k.length && k.every((x) => x === 'meal' || x === 'mealcorr') ? 'meal' : k.length === 1 && k[0] === 'treat' ? 'treat' : 'mixed';
    const start = st.f.start.length === 1 ? st.f.start[0] : k.length === 1 && k[0] === 'mealcorr' ? 'high' : 'any';
    return { type, start };
  }

  // ---------- helpers on the 5-minute series ----------
  function lb (s, t) { let a = 0, b = s.length; while (a < b) { const m = (a + b) >> 1; if (s[m].t < t) a = m + 1; else b = m; } return a; }
  function near (s, t, tol) { tol = tol || 12 * MIN; const i = lb(s, t); let best = null, bd = Infinity; for (const j of [i - 1, i]) { if (j < 0 || j >= s.length) continue; const d = Math.abs(s[j].t - t); if (d < bd) { bd = d; best = s[j]; } } return best && bd <= tol ? best.mg : null; }
  function pts (s, a, b) { const out = []; for (let i = lb(s, a); i < s.length && s[i].t <= b; i++) out.push(s[i]); return out; }
  const slotOf = (t) => { const g = String((t.raw && t.raw.mealGroup) || '').toLowerCase(); if (/^(breakfast|lunch|dinner|snack)$/.test(g)) return g; const h = new Date(t.t).getHours() + new Date(t.t).getMinutes() / 60; return h >= 4 && h < 11 ? 'breakfast' : h >= 11 && h < 16 ? 'lunch' : h >= 16 && h < 22 ? 'dinner' : 'snack'; };
  // the setting that was in effect at time t: today's schedule, walked back through 📜 Settings history
  let CHANGES = [];
  function settingAt (kind, t) {
    const S = C.S;
    const cur = S.sched && Array.isArray(S.sched[kind]) && S.sched[kind].length ? S.sched[kind] : S[kind] != null ? [{ t: '00:00', v: S[kind] }] : [];
    const d = new Date(t); const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const at = (list) => { let v = list.length ? Number(list[0].v) : null; for (const x of list) if (x.t <= hm) v = Number(x.v); return v; };
    let v = at(cur);
    for (const c of CHANGES) { // newest first
      if (c.t <= t) break;
      if (c.what !== kind) continue;
      if (Array.isArray(c.raw && c.raw.fromVal) && c.raw.fromVal.length) v = at(c.raw.fromVal);
      else { const m = String(c.from || '').match(/^\s*(?:1:)?\s*([\d.]+)/); if (m && !/·/.test(c.from)) v = Number(m[1]); }
    }
    return v == null || !isFinite(v) ? null : v;
  }
  const isfAt = (t) => { const v = settingAt('isf', t); return v == null ? null : C.toMg(v); }; // per unit, in mg/dL

  // ---------- find the events ----------
  function events (series, trs) {
    const L = C.toMg(C.S.low), H = C.toMg(C.S.high);
    const all = trs.filter((x) => x.carbs >= 5 || (x.insulin > 0 && !C.isBasal(x))).sort((a, b) => a.t - b.t);
    const out = [];
    let last = -Infinity;
    for (const t of all) {
      if (t.t - last < 30 * MIN && !(t.insulin > 0 && !(t.carbs > 0))) continue; // part of the previous meal
      const ownBolus = all.find((b) => b !== t && b.insulin > 0 && !(b.carbs > 0) && Math.abs(b.t - t.t) <= 30 * MIN);
      const ownFood = all.find((b) => b !== t && b.carbs >= 5 && Math.abs(b.t - t.t) <= 45 * MIN);
      let type;
      const pre = near(series, t.t);
      const units = (t.insulin || 0) + (t.carbs > 0 && ownBolus ? ownBolus.insulin : 0) || Number(t.raw && t.raw.bolusUnits) || 0;
      if (t.carbs > 0) {
        const lowNow = pts(series, t.t - 30 * MIN, t.t + 5 * MIN).some((p) => p.mg < L);
        type = (t.raw && t.raw.lowTreat) || (!units && (TREAT.test(t.notes || '') || lowNow || (pre != null && pre < L + 10))) ? 'treat' : 'meal';
      } else {
        if (ownFood) continue; // the bolus for a meal (counted with the meal)
        type = 'corr';
      }
      last = t.t;
      if (pre == null) continue;
      // clean until the next unrelated food or dose
      const next = all.find((x) => x !== t && x !== ownBolus && x.t > t.t + 20 * MIN);
      const end = Math.min(t.t + 4 * HOUR, next ? next.t : Infinity);
      const at = {};
      for (const h of HOURS) at[h] = t.t + h * HOUR <= end + 5 * MIN ? near(series, t.t + h * HOUR) : null;
      const w = pts(series, t.t, end);
      if (w.length < 6) continue;
      const lowIn = w.some((p) => p.mg < L);
      const peak = Math.max(...w.map((p) => p.mg)), nadir = Math.min(...w.map((p) => p.mg));
      const startState = pre < L ? 'low' : pre > H ? 'high' : 'in';
      const kind = type === 'corr' ? 'corr' : type === 'treat' ? 'treat' : !units ? 'food' : startState === 'high' ? 'mealcorr' : 'meal';
      const hr = new Date(t.t).getHours();
      const tod = hr < 6 ? 'night' : hr < 11 ? 'morning' : hr < 17 ? 'afternoon' : hr < 22 ? 'evening' : 'late';
      out.push({ kind, tod, highIn: peak > H, t: t.t, type, slot: slotOf(t), name: t.notes || (type === 'corr' ? 'Correction' : 'Food'), carbs: t.carbs || 0, units, pre, at, end, lowIn, peak, nadir,
        startState, isf: isfAt(t.t), isfSet: settingAt('isf', t.t), icrSet: settingAt('ratio', t.t), cutBy: next && next.t < t.t + 4 * HOUR ? (next.notes || (next.carbs ? Math.round(next.carbs) + ' g' : next.insulin + ' u')) : '',
        cutTreat: !!(next && next.t < t.t + 4 * HOUR && ((next.raw && next.raw.lowTreat) || (next.carbs > 0 && !(next.insulin > 0) && TREAT.test(next.notes || '')))),
        stacked: all.some((x) => x !== t && x !== ownBolus && x.insulin > 0 && !C.isBasal(x) && x.t < t.t - 15 * MIN && t.t - x.t < 4 * HOUR) });
    }
    return out;
  }
  function filter (list, f) {
    const any = (arr, test) => !arr.length || arr.some(test);
    return list.filter((e) => any(f.kind, (k) => e.kind === k) && any(f.slot, (x) => e.slot === x) && any(f.tod, (x) => e.tod === x) &&
      any(f.start, (x) => e.startState === x) && any(f.after, (x) => (x === 'low' ? e.lowIn : x === 'high' ? e.highIn : !e.lowIn && !e.highIn)));
  }
  function summarize (list) {
    const out = { n: list.length, d: {}, nAt: {} };
    for (const h of HOURS) { const ds = list.map((e) => (e.at[h] != null ? e.at[h] - e.pre : null)).filter((x) => x != null); out.d[h] = median(ds); out.nAt[h] = ds.length; }
    out.low = list.length ? list.filter((e) => e.lowIn).length / list.length : 0;
    out.units = median(list.map((e) => e.units));
    out.carbs = median(list.map((e) => e.carbs));
    out.pre = median(list.map((e) => e.pre));
    out.rise = median(list.map((e) => e.peak - e.pre));
    // corrections: how far one unit really dropped you (by 3 h, or the lowest point if it was cut short)
    const per = list.filter((e) => e.units > 0).map((e) => { const v = e.at[3] != null ? e.at[3] : e.end - e.t >= 2 * HOUR ? e.nadir : null; return v == null ? null : (e.pre - v) / e.units; }).filter((x) => x != null);
    out.perUnit = median(per); out.nPer = per.length;
    out.isf = median(list.map((e) => e.isf));
    return out;
  }

  // ---------- what it means ----------
  function verdict (s) {
    const f = mode();
    const self = !!C.S.selfAdjust;
    const ask = self ? '' : ' Talk it over with your care team before changing it.';
    if (s.n < 3) return { cls: '', text: `Only ${s.n} event${s.n === 1 ? '' : 's'} match. Try a longer time span or looser filters.` };
    if (f.type === 'corr') {
      if (s.perUnit == null || s.isf == null || s.nPer < 3) return { cls: '', text: 'Not enough clean corrections (3+ hours without food or another dose) to judge your ISF yet.' };
      const ratio = s.perUnit / s.isf;
      const real = amt(s.perUnit), set = amt(s.isf);
      if (s.low >= 0.3 || ratio > 1.25) return { cls: 'warn', text: `1 unit dropped you about ${real} ${C.unitLabel()}, but your ISF says ${set}. Corrections are hitting harder than your setting expects${s.low >= 0.3 ? ` (${Math.round(s.low * 100)}% went low)` : ''}: a bigger ISF number (less insulin per correction) may fit better.` + ask };
      if (ratio < 0.75) return { cls: 'warn', text: `1 unit dropped you about ${real} ${C.unitLabel()}, but your ISF says ${set}. Corrections aren’t bringing you down as far as expected: a smaller ISF number (a bit more insulin per correction) may fit better.` + ask };
      return { cls: 'ok', text: `1 unit dropped you about ${real} ${C.unitLabel()}; your ISF says ${set}. That’s a good match. ✅` };
    }
    if (f.type === 'meal') {
      const d4 = s.d[4] != null && s.nAt[4] >= 3 ? s.d[4] : s.d[3] != null && s.nAt[3] >= 3 ? s.d[3] : null;
      const hrs = s.d[4] != null && s.nAt[4] >= 3 ? 4 : 3;
      if (f.start === 'in') {
        if (s.low >= 0.3 || (d4 != null && d4 <= -27)) return { cls: 'warn', text: `Starting in range, you usually end ${d4 != null ? amt(Math.abs(d4)) + ' lower ' : 'lower '}${hrs} h later${s.low >= 0.3 ? `, and ${Math.round(s.low * 100)}% went low` : ''}. The carb ratio may be a bit strong for this meal (a bigger number = less insulin).` + ask };
        if (d4 != null && d4 >= 36) return { cls: 'warn', text: `Starting in range, you’re usually ${amt(d4)} higher ${hrs} h later. The carb ratio may be a bit weak for this meal (a smaller number = more insulin).` + ask };
        if (d4 != null) return { cls: 'ok', text: `Starting in range, you end close to where you started (${signed(d4)} at ${hrs} h). The carb ratio fits.${s.rise >= 63 ? ' The spike in between is about timing (bolus earlier) more than the ratio.' : ''} ✅` };
        return { cls: '', text: 'Most of these meals had something else (food or a dose) within 3 hours, so the end result can’t be judged yet.' };
      }
      if (f.start === 'high') return { cls: '', text: `These meals had a correction built in. ${d4 != null ? `You ended ${signed(d4)} at ${hrs} h.` : ''} If you’re fine with starting-in-range meals but these end low, the ISF part is the stronger piece; if they stay high, it’s weaker.` };
    }
    if (f.type === 'treat') return { cls: '', text: `A low treatment brought you up ${s.d[1] != null ? signed(s.d[1]) + ' in 1 h' : ''}${s.d[2] != null ? ' and ' + signed(s.d[2]) + ' by 2 h' : ''}.` };
    return { cls: '', text: '' };
  }

  // ---------- honest verdicts (verdicts.js): lows count, clean events only, per time-of-day block ----------
  function smartVerdict (list, type, label, foot) {
    const V = window.CGMHubVerdicts;
    const box = el('div', 'ex-smart');
    const ask = C.S.selfAdjust ? '' : ' Talk it over with your care team before changing it.';
    const ev = list.map((e) => Object.assign({}, e, { units: e.units || 0, isfSet: e.isf, icrSet: e.icrSet, endBg: e.endBg }));
    const run = (l) => (type === 'corr' ? V.isfVerdict(l) : V.icrVerdict(l));
    const blocks = V.byBlock(ev, run);
    const show = blocks.length > 1 ? blocks : [Object.assign({ label: '' }, run(ev))];
    const excluded = [];
    for (const b of show) {
      const v = b.verdict;
      const head = [label, b.label].filter(Boolean).join(' · ');
      const icon = v.cls === 'ok' ? '✅ ' : v.cls === 'warn' ? '⚠️ ' : v.cls === 'tip' ? '⏱️ ' : 'ℹ️ ';
      box.appendChild(el('p', 'ex-verdict ' + (v.cls === 'none' ? '' : v.cls === 'tip' ? 'warn' : v.cls), icon + (head ? head + ': ' : '') + v.text + (v.cls === 'warn' && !/Not enough|Early hint/.test(v.text) ? ask : '')));
      if (type === 'meal' && b.wider && b.wider.lows) {
        const why = { extra: 0, stacked: 0, corr: 0, range: 0, clean: 0 };
        for (const r of b.rows.filter((r) => r.o.lowInterrupted)) {
          if (!r.why.length) why.clean++;
          if (r.why.some((w) => /extra insulin/.test(w))) why.extra++;
          if (r.why.some((w) => /still working/.test(w))) why.stacked++;
          if (r.why.some((w) => /correction in it/.test(w))) why.corr++;
        }
        const parts = [why.extra && why.extra + ' had extra insulin on top of carbs ÷ ratio', why.corr && why.corr + ' included a correction', why.stacked && why.stacked + ' had an earlier dose still working', why.clean && why.clean + ' clean (points at the ratio itself)'].filter(Boolean);
        if (b.wider.share >= 0.25 && why.clean < b.wider.lows) box.appendChild(el('p', 'ex-verdict warn', '⬇️ ' + (head ? head + ': ' : '') + b.wider.lows + ' of ' + b.wider.n + ' meals went low or near-low (≤ ' + C.fmtBG(V.T.nearLow) + ') or needed sugar. ' + parts.join(', ') + '.' + (why.extra + why.corr + why.stacked > why.clean ? ' Look at corrections and extra insulin first.' : '')));
      }
      for (const r of b.rows) if (!r.clean) excluded.push(r);
    }
    if (excluded.length) {
      const det = el('details', 'more-det'); det.appendChild(el('summary', null, 'Why ' + excluded.length + ' event' + (excluded.length === 1 ? ' wasn’t' : 's weren’t') + ' used for the verdict'));
      const ul = el('ul', 'ex-why');
      for (const r of excluded.sort((a, b) => b.e.t - a.e.t)) ul.appendChild(el('li', null, new Date(r.e.t).toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + C.clockTime(r.e.t) + ': ' + r.why.join('; ') + (r.o.lowInterrupted ? ' · ⬇️ went to ' + C.fmtBG(r.o.nadir) : '')));
      det.appendChild(ul); box.appendChild(det);
    }
    if (foot !== false) box.appendChild(el('p', 'muted small', 'Lows count: a meal or correction that dips to ' + C.fmtBG(V.T.nearLow) + ' or needs sugar is never dropped. “Fits” needs 3+ clean events (no extra insulin, nothing still working' + (type === 'meal' ? ', starting ' + C.fmtBG(V.T.icrLo) + '–' + C.fmtBG(V.T.icrHi) : '') + ').'));
    return box;
  }

  // ---------- drawing ----------
  function overlay (list) {
    const W = 320, Hh = 150, padL = 26, padR = 8, padT = 8, padB = 18;
    const T = 4 * HOUR;
    const curves = list.map((e) => ({ e, p: e.raw.filter((p) => p.t >= e.t && p.t <= e.end).map((p) => ({ x: p.t - e.t, y: p.mg - e.pre })) }));
    const ys = curves.flatMap((c) => c.p.map((p) => p.y));
    const lo = Math.min(-90, ...ys), hi = Math.max(90, ...ys);
    const x = (v) => padL + (v / T) * (W - padL - padR), y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (Hh - padT - padB);
    const svg = sv('svg', { viewBox: `0 0 ${W} ${Hh}`, class: 'mini-chart ex-chart', role: 'img', 'aria-label': 'All matching events, lined up at the start' });
    svg.appendChild(sv('line', { x1: padL, x2: W - padR, y1: y(0), y2: y(0), class: 'mc-line' }));
    svg.appendChild(sv('text', { x: padL - 3, y: y(0) + 3, class: 'mc-y' }, '0'));
    for (const v of [-54, 54]) svg.appendChild(sv('text', { x: padL - 3, y: y(v) + 3, class: 'mc-y' }, (v > 0 ? '+' : '−') + amt(Math.abs(v))));
    for (const h of HOURS) { svg.appendChild(sv('line', { x1: x(h * HOUR), x2: x(h * HOUR), y1: padT, y2: Hh - padB, class: 'mc-grid' })); svg.appendChild(sv('text', { x: x(h * HOUR), y: Hh - 5, class: 'mc-x' }, h + ' h')); }
    for (const c of curves) {
      let d = ''; let prev = null;
      for (const p of c.p) { d += (prev && p.x - prev.x <= 15 * MIN ? 'L' : 'M') + x(p.x).toFixed(1) + ' ' + y(p.y).toFixed(1); prev = p; }
      if (d) svg.appendChild(sv('path', { d, class: 'ex-path' + (c.e.lowIn ? ' low' : '') }));
    }
    // the typical (median) curve every 15 min
    const med = [];
    for (let m = 0; m <= 240; m += 15) { const v = median(curves.map((c) => { const q = c.p.find((p) => Math.abs(p.x - m * MIN) <= 8 * MIN); return q ? q.y : null; })); if (v != null) med.push([m * MIN, v]); }
    if (med.length > 1) svg.appendChild(sv('path', { d: med.map(([a, b], i) => (i ? 'L' : 'M') + x(a).toFixed(1) + ' ' + y(b).toFixed(1)).join(''), class: 'ex-med' }));
    return svg;
  }

  // ---------- UI ----------
  let data = null, busy = false, exOpen = false;
  async function load () {
    const b = Date.now(), a = b - st.days * DAY;
    const key = st.days;
    if (data && data.key === key && Date.now() - data.at < 5 * MIN) return data;
    const I = window.CGMHubInsights;
    const d = await I.loadData(a, b);
    let all = [];
    try { if (window.CGMHubChanges) all = await window.CGMHubChanges.list(); } catch (e) { /* none */ }
    CHANGES = all;
    const changes = all.filter((c) => c.t >= a || String(c.t) === st.split); // keep the one you're comparing, even if it's older than the window
    const ev = events(d.series, d.trs);
    for (const e of ev) {
      e.raw = pts(d.series, e.t - 15 * MIN, e.t + 4 * HOUR);
      const last = e.raw.filter((p) => p.t <= e.end).pop();
      e.endBg = last ? last.mg : null; e.endH = last ? (last.t - e.t) / HOUR : null;
    }
    data = { key, at: Date.now(), ev, changes };
    return data;
  }
  function chips (box, items, cur, on) {
    const row = el('div', 'chips ex-chips');
    for (const [v, label] of items) { const c = el('button', 'chip' + (cur === v ? ' on' : ''), label); c.type = 'button'; c.setAttribute('aria-pressed', String(cur === v)); c.addEventListener('click', () => on(v)); row.appendChild(c); }
    box.appendChild(row);
  }
  async function render () {
    const box = $('ex-body');
    if (!box || busy) return;
    box.textContent = '';
    // quick check: pick what to check, then just the one follow-up that matters for it
    const qc = el('div', 'ex-quick');
    qc.appendChild(el('div', 'small b', '⚡ Quick check: what do you want to look at?'));
    const qrow = el('div', 'ex-qrow');
    for (const q of QUICK) {
      const c = el('button', 'ex-qbtn' + (st.quick === q.key ? ' on' : '')); c.type = 'button'; c.setAttribute('aria-pressed', String(st.quick === q.key));
      c.appendChild(el('b', null, q.label)); c.appendChild(el('small', null, q.sub));
      c.addEventListener('click', () => { st.quick = q.key; st.preset = ''; st.f = Object.assign(F0(), JSON.parse(JSON.stringify(q.f))); render(); });
      qrow.appendChild(c);
    }
    qc.appendChild(qrow);
    const Q = QUICK.find((q) => q.key === st.quick);
    if (Q) {
      qc.appendChild(el('p', 'muted small ex-tip', Q.tip));
      for (const [title, key, items] of Q.ask) {
        qc.appendChild(el('div', 'small b', title));
        const row = el('div', 'chips ex-chips');
        const any = el('button', 'chip' + (!st.f[key].length ? ' on' : ''), 'Any'); any.type = 'button';
        any.addEventListener('click', () => { st.f[key] = []; render(); }); row.appendChild(any);
        for (const [v, label] of items) {
          const on = st.f[key].includes(v);
          const c = el('button', 'chip' + (on ? ' on' : ''), label); c.type = 'button'; c.setAttribute('aria-pressed', String(on));
          c.addEventListener('click', () => { st.f[key] = on ? st.f[key].filter((x) => x !== v) : st.f[key].concat([v]); render(); });
          row.appendChild(c);
        }
        qc.appendChild(row);
      }
      if (Q.key === 'icr') {
        const lab = el('label', 'check small'); const cb = el('input'); cb.type = 'checkbox'; cb.checked = st.f.start.length === 1 && st.f.start[0] === 'in';
        cb.addEventListener('change', () => { st.f.start = cb.checked ? ['in'] : []; render(); });
        lab.appendChild(cb); lab.appendChild(el('span', null, ' Only when I started in range (takes corrections out of it)'));
        qc.appendChild(lab);
      }
      qc.appendChild(el('div', 'small b', 'Over the last'));
      chips(qc, [[7, '7 days'], [14, '14 days'], [30, '30 days'], [90, '90 days']], st.days, (v) => { st.days = v; data = null; render(); });
    }
    box.appendChild(qc);
    // presets (shortcuts that set the filters below), inside the full filters
    const pre = el('div', 'chips ex-presets');
    for (const p of PRESETS) { const c = el('button', 'chip' + (st.preset === p.key ? ' on' : ''), p.label); c.type = 'button'; c.addEventListener('click', () => { st.preset = p.key; st.quick = ''; st.f = Object.assign(F0(), JSON.parse(JSON.stringify(p.f))); render(); }); pre.appendChild(c); }
    const P = PRESETS.find((p) => p.key === st.preset);
    // filters: tap any number of chips in each group
    const names = (group, key) => st.f[key].map((v) => (group.find((g) => g[0] === v) || ['', v])[1].replace(/^[^A-Za-z]+/, '').replace(/ \d.*$/, '')).join(' / ');
    const sumTxt = [st.f.kind.length ? names(KIND, 'kind') : 'everything', st.f.slot.length ? names(SLOT, 'slot') : '', st.f.tod.length ? names(TOD, 'tod') : '', st.f.start.length ? 'starting ' + names(START, 'start').toLowerCase() : '', st.f.after.length ? names(AFTER, 'after').toLowerCase() : '', st.days + ' days'].filter(Boolean).join(' · ');
    const fl = el('details', 'ex-filters'); fl.appendChild(el('summary', null, '⚙️ ' + (st.quick ? 'All filters' : 'Filters') + ': ' + sumTxt));
    fl.appendChild(el('div', 'small b', 'Shortcuts'));
    fl.appendChild(pre);
    if (P) fl.appendChild(el('p', 'muted small ex-tip', P.tip));
    const group = (title, key, items) => {
      fl.appendChild(el('div', 'small b', title));
      const row = el('div', 'chips ex-chips');
      for (const [v, label] of items) {
        const on = st.f[key].includes(v);
        const c = el('button', 'chip' + (on ? ' on' : ''), label); c.type = 'button'; c.setAttribute('aria-pressed', String(on));
        c.addEventListener('click', () => { st.f[key] = on ? st.f[key].filter((x) => x !== v) : st.f[key].concat([v]); st.preset = ''; render(); });
        row.appendChild(c);
      }
      fl.appendChild(row);
    };
    fl.appendChild(el('p', 'muted small', 'Tap as many as you like. Nothing picked in a group = any.'));
    group('Type', 'kind', KIND);
    group('Meal', 'slot', SLOT);
    group('Time of day', 'tod', TOD);
    group('Glucose before', 'start', START);
    group('What happened after', 'after', AFTER);
    fl.appendChild(el('div', 'small b', 'Time span'));
    chips(fl, [[3, '3 days'], [7, '7 days'], [14, '14 days'], [30, '30 days'], [60, '60 days'], [90, '90 days']], st.days, (v) => { st.days = v; data = null; render(); });
    const clr = el('button', 'link small', 'Clear all filters'); clr.type = 'button';
    clr.addEventListener('click', () => { st.f = F0(); st.preset = ''; st.quick = ''; render(); });
    fl.appendChild(clr);
    fl.open = exOpen || (!st.preset && !st.quick);
    fl.addEventListener('toggle', () => { exOpen = fl.open; });
    box.appendChild(fl);
    const res = el('div', 'ex-res'); box.appendChild(res);
    res.appendChild(el('p', 'muted small', 'Looking…'));
    busy = true;
    let d;
    try { d = await load(); } catch (e) { res.textContent = ''; res.appendChild(el('p', 'muted', 'Couldn’t load your data (offline?).')); busy = false; return; }
    busy = false;
    res.textContent = '';
    const list = filter(d.ev, st.f);
    // before / after a settings change
    if (d.changes.length) {
      const sp = el('label', 'field ex-split'); sp.appendChild(el('span', null, '📜 Compare before / after a change'));
      const sel = el('select');
      sel.appendChild(new Option('No comparison', ''));
      for (const c of d.changes) sel.appendChild(new Option(new Date(c.t).toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' · ' + (window.CGMHubChanges.KINDS[c.what] || ['', c.what])[1] + ': ' + c.from + ' → ' + c.to, String(c.t)));
      sel.value = st.split; sel.addEventListener('change', () => { st.split = sel.value; render(); });
      sp.appendChild(sel); res.appendChild(sp);
    }
    if (!list.length) { res.appendChild(el('p', 'muted', 'Nothing matches. Try another preset, a longer time span, or looser filters.')); return; }
    const split = Number(st.split) || 0;
    const groups = split ? [['Before', list.filter((e) => e.t < split)], ['After', list.filter((e) => e.t >= split)]] : [['', list]];
    const sums = groups.map(([n, l]) => [n, l, summarize(l)]);
    // the numbers
    const tbl = el('div', 'ex-table' + (split ? ' two' : ''));
    const row = (label, vals, cls) => { const r = el('div', 'ex-row' + (cls ? ' ' + cls : '')); r.appendChild(el('span', null, label)); vals.forEach((v) => r.appendChild(el('b', null, v))); tbl.appendChild(r); };
    if (split) row('', sums.map(([n, l]) => n + ' (' + l.length + ')'), 'head');
    else row('Events', [String(list.length)]);
    row('Starting at', sums.map(([, , s]) => (s.pre != null ? C.fmtBG(s.pre) : '–')));
    for (const h of HOURS) row(h + ' h later', sums.map(([, , s]) => (s.nAt[h] ? signed(s.d[h]) + (s.nAt[h] < s.n ? ' (' + s.nAt[h] + ')' : '') : '–')));
    row('Went low', sums.map(([, l, s]) => (l.length ? Math.round(s.low * 100) + '%' : '–')));
    const M = mode();
    if (M.type !== 'corr') row(M.type === 'treat' ? 'Carbs' : 'Carbs · insulin', sums.map(([, , s]) => (s.carbs != null ? Math.round(s.carbs) + ' g' : '–') + (M.type !== 'treat' ? ' · ' + (s.units != null ? Math.round(s.units * 10) / 10 + ' u' : '–') : '')));
    if (M.type === 'corr') {
      row('Insulin', sums.map(([, , s]) => (s.units != null ? Math.round(s.units * 10) / 10 + ' u' : '–')));
      row('1 unit dropped you', sums.map(([, , s]) => (s.perUnit != null ? amt(s.perUnit) + ' ' + C.unitLabel() : '–')), 'key');
      row('Your ISF says', sums.map(([, , s]) => (s.isf != null ? amt(s.isf) + ' ' + C.unitLabel() : '–')));
    }
    res.appendChild(tbl);
    res.appendChild(el('p', 'muted small', 'Changes are the typical (median) value from where you started. Each event only counts until the next food or dose; (n) = how many lasted that long.'));
    // what it means
    const smart = window.CGMHubVerdicts && (M.type === 'corr' || M.type === 'meal');
    if (smart) {
      // the ICR check looks at every meal in the same filters (any start), so lows can't hide
      const wide = M.type === 'meal' ? filter(d.ev, Object.assign({}, st.f, { kind: ['meal', 'mealcorr'], start: [] })) : list;
      const wg = split ? [['Before', wide.filter((e) => e.t < split)], ['After', wide.filter((e) => e.t >= split)]] : [['', wide]];
      wg.forEach(([n, l], i) => res.appendChild(smartVerdict(l, M.type, n, i === wg.length - 1)));
    } else for (const [n, , s] of sums) { const v = verdict(s); if (v.text) res.appendChild(el('p', 'ex-verdict ' + v.cls, (n ? n + ': ' : '') + v.text)); }
    // chart
    const ch = el('div', 'ex-chart-box');
    ch.appendChild(overlay(list));
    ch.appendChild(el('div', 'muted small', 'Every event lined up at the start · bold = typical · red = went low'));
    res.appendChild(ch);
    // every event in a table, with average and median at the bottom
    res.appendChild(eventTable(list));
  }

  // ---------- the table: one row per event + Average / Median ----------
  const mean = (a) => { a = a.filter((x) => x != null && isFinite(x)); return a.length ? a.reduce((s2, x) => s2 + x, 0) / a.length : null; };
  const dropPerUnit = (e) => { if (!(e.units > 0)) return null; const v = e.at[3] != null ? e.at[3] : e.end - e.t >= 2 * HOUR ? e.nadir : null; return v == null ? null : (e.pre - v) / e.units; };
  function eventTable (list) {
    const f = mode();
    const ICON = { corr: '💧', mealcorr: '🍽️💧', meal: '🍽️', food: '🍪', treat: '🍬' };
    const kinds = new Set(list.map((e) => e.kind));
    const r1 = (v) => Math.round(v * 10) / 10;
    // [header, value(e) as number|null, format(number) → text, text for the copy]
    const cols = [
      ['Date', null],
      kinds.size > 1 ? ['Type', null] : null,
      f.type !== 'corr' && st.f.slot.length !== 1 ? ['Meal', null] : null,
      ['Start', (e) => e.pre, (v) => C.fmtBG(v)],
      f.type !== 'corr' ? ['Carbs', (e) => e.carbs || null, (v) => Math.round(v) + 'g'] : null,
      f.type !== 'treat' ? ['Insulin', (e) => e.units || null, (v) => r1(v) + 'u'] : null,
      [...kinds].some((k) => k === 'meal' || k === 'mealcorr') ? ['ICR', (e) => (e.kind === 'meal' || e.kind === 'mealcorr' ? e.icrSet : null), (v) => '1:' + r1(v)] : null,
      [...kinds].some((k) => k === 'corr' || k === 'mealcorr') ? ['ISF', (e) => (e.kind === 'corr' || e.kind === 'mealcorr' ? e.isfSet : null), (v) => String(r1(v))] : null,
      ['1 h', (e) => (e.at[1] != null ? e.at[1] - e.pre : null), signed],
      ['2 h', (e) => (e.at[2] != null ? e.at[2] - e.pre : null), signed],
      ['3 h', (e) => (e.at[3] != null ? e.at[3] - e.pre : null), signed],
      ['4 h', (e) => (e.at[4] != null ? e.at[4] - e.pre : null), signed],
      ['End', (e) => e.endBg, (v) => C.fmtBG(v)],
      f.type !== 'corr' ? ['Peak', (e) => e.peak - e.pre, signed] : null,
      list.some((e) => e.kind === 'corr' && dropPerUnit(e) != null) ? ['Drop / u', (e) => (e.kind === 'corr' ? dropPerUnit(e) : null), (v) => amt(v)] : null,
      ['Low', (e) => (e.lowIn ? 1 : 0), (v) => (v ? '⬇️' : '–')],
    ].filter(Boolean);
    const rows = list.slice().sort((a, b) => b.t - a.t).slice(0, 120);
    const wrap = el('div', 'ex-tbl-wrap');
    const head = el('div', 'ex-tbl-head');
    head.appendChild(el('div', 'small b', '📋 All ' + list.length + ' events'));
    const copy = el('button', 'link small', 'Copy table'); copy.type = 'button';
    head.appendChild(copy);
    wrap.appendChild(head);
    const scroller = el('div', 'ex-tbl-scroll');
    const tbl = el('table', 'ex-tbl');
    const thead = el('thead'); const hr = el('tr');
    cols.forEach((c) => hr.appendChild(el('th', null, c[0])));
    thead.appendChild(hr); tbl.appendChild(thead);
    const tb = el('tbody');
    const text = [cols.map((c) => c[0]).join('\t')];
    for (const e of rows) {
      const tr = el('tr', 'tap' + (e.lowIn ? ' low' : ''));
      const cells = [];
      for (const c of cols) {
        let v;
        if (c[0] === 'Date') v = new Date(e.t).toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + new Date(e.t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s?([ap])\.?m\.?/i, (m, x) => x.toLowerCase());
        else if (c[0] === 'Meal') v = e.kind === 'corr' ? '' : e.slot.charAt(0).toUpperCase() + e.slot.slice(1, 3);
        else if (c[0] === 'Type') v = ICON[e.kind] || '';
        else { const n = c[1](e); v = n == null ? '–' : c[2](n) + (c[0] === 'End' && e.endH != null ? ' @' + (Math.round(e.endH * 2) / 2) + 'h' : ''); }
        const td = el('td', /^[+−-]/.test(v) ? (v[0] === '+' ? 'up' : 'down') : null, v);
        tr.appendChild(td); cells.push(v);
      }
      tr.title = e.name + (e.cutBy ? ' · counted until ' + C.clockTime(e.end) + ' (' + e.cutBy + ')' : '');
      tr.addEventListener('click', () => { if (window.CGMHubMini) window.CGMHubMini.open('🔎 ' + e.name, e.t - 30 * MIN, e.t + 4.5 * HOUR, { mark: e.t, cut: e.end < e.t + 4 * HOUR ? e.end : null, sub: e.cutBy ? 'counted until ' + C.clockTime(e.end) + ' (' + e.cutBy + ')' : '' }); });
      tb.appendChild(tr);
      text.push(cells.join('\t'));
    }
    tbl.appendChild(tb);
    const tf = el('tfoot');
    for (const [label, fn] of [['Average', mean], ['Median', median]]) {
      const tr = el('tr'); const cells = [];
      for (const c of cols) {
        let v;
        if (c[0] === 'Date') v = label;
        else if (c[0] === 'Meal' || c[0] === 'Type') v = '';
        else if (c[0] === 'Low') { const n = list.filter((e) => e.lowIn).length; v = label === 'Average' ? Math.round((n / list.length) * 100) + '%' : n + '/' + list.length; }
        else { const n = fn(list.map(c[1])); v = n == null ? '–' : c[2](n); }
        tr.appendChild(el('td', null, v)); cells.push(v);
      }
      tf.appendChild(tr); text.push(cells.join('\t'));
    }
    tbl.appendChild(tf);
    scroller.appendChild(tbl);
    wrap.appendChild(scroller);
    wrap.appendChild(el('p', 'muted small', 'Changes are from the start, in ' + C.unitLabel() + '. – = something else (food or a dose) happened before then, so it isn’t counted. End = your glucose where the event stopped counting (@ hours after). ICR / ISF = the setting in effect then (from 📜 Settings history).' + (kinds.has('corr') && !list.some((e) => e.kind === 'corr' && dropPerUnit(e) != null) ? ' Drop / u is hidden: it needs a correction with 2+ hours before the next food or dose.' : kinds.has('corr') ? ' Drop / u is for corrections only.' : '') + ' Tap a row for its chart. Swipe sideways for more columns.'));
    copy.addEventListener('click', async () => {
      const txt = text.join('\n');
      try { await navigator.clipboard.writeText(txt); copy.textContent = '✅ Copied'; }
      catch (e) { const ta = el('textarea', 'ex-copy'); ta.value = txt; ta.readOnly = true; wrap.appendChild(ta); ta.select(); copy.textContent = 'Select all & copy below'; }
      setTimeout(() => { copy.textContent = 'Copy table'; }, 2500);
    });
    return wrap;
  }

  C.hooks.view.push((v) => { if (v === 'trends') render(); });
  C.hooks.logSaved.push(() => { data = null; });
  // from a "did it help?" reminder: the right question, split at that change
  function focusChange (c) {
    const slotOf = (w) => { const m = /^(\d\d):/.exec(w || ''); if (!m) return []; const h = Number(m[1]); return h >= 4 && h < 11 ? ['breakfast'] : h >= 11 && h < 16 ? ['lunch'] : h >= 16 && h < 22 ? ['dinner'] : []; };
    st.f = F0();
    if (c.what === 'isf') st.f.kind = ['corr'];
    else if (c.what === 'ratio') { st.f.kind = ['meal']; st.f.start = ['in']; st.f.slot = slotOf(c.win); }
    else if (c.what === 'basal' || c.what === 'target') st.f.after = [];
    st.preset = ''; st.quick = c.what === 'isf' ? 'isf' : c.what === 'ratio' ? 'icr' : ''; st.split = String(c.t);
    st.days = [14, 30, 60, 90].find((d) => d * DAY >= (Date.now() - c.t) * 2) || 90;
    data = null;
    C.go('trends');
    setTimeout(() => { render(); const card = $('ex-card'); if (card) card.scrollIntoView({ behavior: 'smooth' }); }, 300);
  }
  window.CGMHubExplore = { render, events, summarize, filter, focusChange };
})();
