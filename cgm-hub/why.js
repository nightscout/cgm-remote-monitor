/* CGM Hub: 🔬 Why it happens.
 * The Scientist lab used to ask you to pick one cause per spike or dip. This does the noticing instead:
 *  - every spike (over 180 mg/dL) and dip (under 72) is stamped automatically with what the app can see:
 *    cycle phase and day, time of day, the meal before it (carbs, fat), how long after eating the bolus went in,
 *    extra insulin on board, exercise, short sleep, low mood, a recent setting change, a rebound after a low treatment;
 *  - you only add what the app cannot know (stress, sick, alcohol, ate more or less than dosed for);
 *  - the pattern finder groups swings by direction and time of day and ranks what keeps showing up with them,
 *    with counts and a confidence note. When nothing else explains a group, it names a possible setting
 *    (carb ratio, correction factor, long-acting insulin) as a question for your care team, never as an order;
 *  - the same engine feeds the evidence packet saved with a setting change and the before / after check.
 * The pure functions (detect, contextFor, analyze, compare) work without a browser so they can be tested. */
(function (root) {
  'use strict';
  const MIN = 60000, HOUR = 3600000, DAY = 86400000;
  const HI = 180, LO = 72; // mg/dL: the same lines the Scientist lab has always used
  const EARLY = 3, FAIR = 5, STEADY = 8; // how many swings in a group before the wording gets firmer

  // ---------- labels: what the app notices by itself (AUTO) and what only you can say (PICK) ----------
  const AUTO = {
    menstrual: ['🩸', 'Period'], follicular: ['🌸', 'Follicular phase'], ovulation: ['🥚', 'Ovulation'], luteal: ['🌙', 'Luteal phase'],
    highfat: ['🍕', 'High-fat meal'], latebolus: ['⏰', 'Bolus after eating'], nobolus: ['💉', 'No bolus with the meal'], stacked: ['📚', 'Extra insulin on board'],
    exercise: ['🏃', 'Exercise'], sleep: ['😴', 'Short sleep'], lowmood: ['☁️', 'Low mood'], newsetting: ['⚙️', 'Setting changed lately'], rebound: ['🍬', 'After a low treatment'],
  };
  const PICK = {
    stress: ['😰', 'Stress'], sick: ['🤒', 'Sick'], alcohol: ['🍷', 'Alcohol'], atemore: ['🍪', 'Ate extra'], ateless: ['🍽️', 'Ate less than dosed for'],
    veggies: ['🥦', 'Veggies first'], unlogged: ['📝', 'Forgot to log something'], unknown: ['❓', 'Nothing I can think of'],
  };
  // what to offer, by direction: a short row first, the rest behind "More"
  const PICKS = {
    spike: { main: ['stress', 'sick', 'alcohol', 'atemore'], more: ['unlogged', 'latebolus', 'exercise', 'sleep', 'highfat', 'veggies'] },
    dip: { main: ['ateless', 'exercise', 'alcohol', 'sick'], more: ['unlogged', 'stress', 'sleep', 'veggies', 'highfat'] },
  };
  const TOD = { night: '🌙 Overnight', morning: '🌅 Morning', afternoon: '☀️ Afternoon', evening: '🌆 Evening', late: '🌃 Late night' };
  const TOD_HOURS = { night: [0, 6], morning: [6, 11], afternoon: [11, 17], evening: [17, 22], late: [22, 24] };
  const PHASES = ['menstrual', 'follicular', 'ovulation', 'luteal'];
  const labelOf = (k) => AUTO[k] || PICK[k] || ['🏷️', k];
  // these describe the swing but do not explain it away; anything else does
  const NOT_EXPLAIN = new Set(['unknown', 'veggies', 'newsetting'].concat(PHASES));

  const HYP = {
    icr_weak: ['Carb ratio may be too weak around this time', 'Fast-absorbing food can look the same.'],
    isf_weak: ['Correction factor may be too weak around this time', 'Food or stress after the correction can look the same.'],
    basal_low: ['Long-acting insulin may be running short', 'Unlogged food can look the same.'],
    unlogged: ['Nothing was logged before these', 'Check for unlogged food or insulin, or a basal gap.'],
    icr_strong: ['Carb ratio may be too strong around this time', 'Eating less than you dosed for can look the same.'],
    isf_strong: ['Correction factor may be too strong around this time', 'Activity after a correction can look the same.'],
    basal_high: ['Long-acting insulin may be a little high', 'Skipped food or extra activity can look the same.'],
  };

  // ---------- small helpers ----------
  function lb (s, t) { let a = 0, b = s.length; while (a < b) { const m = (a + b) >> 1; if (s[m].t < t) a = m + 1; else b = m; } return a; }
  function near (s, t, tol) {
    tol = tol || 12 * MIN;
    const i = lb(s, t);
    let best = null, bd = Infinity;
    for (const j of [i - 1, i]) { if (j < 0 || j >= s.length) continue; const d = Math.abs(s[j].t - t); if (d < bd) { bd = d; best = s[j]; } }
    return best && bd <= tol ? best.mg : null;
  }
  const todOf = (t) => { const h = new Date(t).getHours(); return h < 6 ? 'night' : h < 11 ? 'morning' : h < 17 ? 'afternoon' : h < 22 ? 'evening' : 'late'; };
  const keysOf = (s) => Array.from(new Set((s.flags || []).concat(s.tags || [])));
  const has = (s, k) => keysOf(s).includes(k);
  const explained = (s) => keysOf(s).some((k) => !NOT_EXPLAIN.has(k));
  const LOWTREAT = /\b(low|hypo)\b|jelly ?beans?|juice|glucose|dex(tro)?|skittles|gummies|smarties|rockets|candy|sugar tabs?|gatorade|g ?perform/i;
  const isTreat = (x) => x.carbs > 0 && !!((x.raw && x.raw.lowTreat) || (!(x.insulin > 0) && LOWTREAT.test(x.notes || '')));
  const isFood = (x) => x.carbs >= 10 && !isTreat(x);

  // ---------- 1. find the spikes and dips in an ascending list of {t, mg} ----------
  function detect (pts) {
    const out = [];
    let run = null, prev = null;
    const close = () => {
      if (run && run.pts.length >= 2) {
        const ext = run.kind === 'spike' ? run.pts.reduce((a, p) => (p.mg > a.mg ? p : a)) : run.pts.reduce((a, p) => (p.mg < a.mg ? p : a));
        out.push({ id: run.kind + ':' + Math.round(run.pts[0].t / (5 * MIN)), kind: run.kind, t: ext.t, mg: ext.mg, start: run.pts[0].t, end: run.pts[run.pts.length - 1].t });
      }
      run = null;
    };
    for (const p of pts) {
      const kind = p.mg > HI ? 'spike' : p.mg < LO ? 'dip' : null;
      if (run && prev && p.t - prev.t > 30 * MIN) close(); // a gap in the data ends the run
      if (!kind || (run && run.kind !== kind)) close();
      if (kind) { if (!run) run = { kind, pts: [] }; run.pts.push(p); }
      prev = p;
    }
    close();
    return out;
  }

  // ---------- 2. what was going on around one swing ----------
  // env: { trs (ascending, normalised treatments), series (ascending {t, mg}), isBasal(t), cycle(t) -> {phase, day}|null,
  //        health(t) -> that day's Health summary|null, changes: [{t, what}] }
  function contextFor (sw, env) {
    const trs = env.trs || [];
    const isBasal = env.isBasal || (() => false);
    const foods = env.foods || trs.filter(isFood);
    const doses = env.doses || trs.filter((x) => x.insulin > 0 && !isBasal(x));
    const flags = [];
    const ctx = { tod: todOf(sw.start), flags, meal: null, corr: null, cycleDay: null, phase: null };

    // the meal: the last food before it started (within 5 h), plus anything eaten within 45 min of that
    let last = null;
    for (const f of foods) if (f.t <= sw.start + 10 * MIN && sw.start - f.t <= 5 * HOUR) last = f;
    let mealWin = null;
    if (last) {
      const cl = foods.filter((f) => f.t <= sw.start + 10 * MIN && Math.abs(f.t - last.t) <= 45 * MIN);
      const first = Math.min.apply(null, cl.map((f) => f.t));
      const sum = (k) => cl.reduce((s, f) => s + (Number(f[k]) || Number(f.nutrients && f.nutrients[k]) || 0), 0);
      const bol = doses.filter((d) => d.t >= first - 45 * MIN && d.t <= first + 90 * MIN).sort((a, b) => a.t - b.t);
      const carbs = cl.reduce((s, f) => s + f.carbs, 0);
      const bolusMin = bol.length ? Math.round((bol[0].t - first) / MIN) : null;
      ctx.meal = { t: first, carbs: Math.round(carbs), fat: Math.round(sum('fat')), protein: Math.round(sum('protein')), mins: Math.round((sw.start - first) / MIN), bolusMin, units: bol.reduce((s, d) => s + d.insulin, 0), pre: near(env.series || [], first) };
      mealWin = [first - 45 * MIN, first + 90 * MIN];
      if (bolusMin == null && carbs >= 15) flags.push('nobolus');
      else if (bolusMin != null && bolusMin >= 15) flags.push('latebolus');
      if (ctx.meal.fat >= 25) flags.push('highfat');
    }
    // insulin in the last 4 h that was not the meal's own bolus
    const others = doses.filter((d) => d.t < sw.start && sw.start - d.t <= 4 * HOUR && !(mealWin && d.t >= mealWin[0] && d.t <= mealWin[1]));
    if (others.length) ctx.corr = { n: others.length, units: others.reduce((s, d) => s + d.insulin, 0) };
    if (sw.kind === 'dip' && ((ctx.meal && ctx.meal.units > 0 && others.length >= 1) || others.length >= 2)) flags.push('stacked');
    if (sw.kind === 'spike' && trs.some((x) => isTreat(x) && x.t <= sw.start && sw.start - x.t <= 3 * HOUR)) flags.push('rebound');

    // body and life
    const exTr = trs.some((x) => /exercise|workout/i.test(x.eventType || '') && x.t <= sw.start + 15 * MIN && x.t + (x.duration || 0) * MIN >= sw.start - 6 * HOUR);
    let exH = false;
    for (const t of [sw.start, sw.start - 6 * HOUR]) { const h = env.health && env.health(t); if (h && (h.exercise || []).some((e) => e.end >= sw.start - 6 * HOUR && e.start <= sw.start + 15 * MIN)) exH = true; }
    if (exTr || exH) flags.push('exercise');
    const hs = env.health && env.health(sw.start);
    if (hs && hs.sleepMin && hs.sleepMin < 360) flags.push('sleep');
    if (trs.some((x) => x.eventType === 'Mood' && x.mood >= 1 && x.mood <= 2 && x.t <= sw.start && sw.start - x.t <= 24 * HOUR)) flags.push('lowmood');
    if ((env.changes || []).some((c) => c.t <= sw.start && sw.start - c.t <= 3 * DAY)) flags.push('newsetting');
    const ph = env.cycle && env.cycle(sw.start);
    if (ph && ph.phase) { flags.push(ph.phase); ctx.phase = ph.phase; ctx.cycleDay = ph.day; }
    return ctx;
  }

  // the same flags as short sentences ("⏰ Bolus 22 min after eating")
  function flagLines (ctx) {
    return (ctx.flags || []).map((k) => {
      const [ic, lb2] = labelOf(k);
      if (k === 'latebolus' && ctx.meal && ctx.meal.bolusMin != null) return ic + ' Bolus ' + ctx.meal.bolusMin + ' min after eating';
      if (k === 'highfat' && ctx.meal) return ic + ' High-fat meal (' + ctx.meal.fat + ' g fat)';
      if (PHASES.includes(k) && ctx.cycleDay) return ic + ' ' + lb2 + ', day ' + ctx.cycleDay;
      return ic + ' ' + lb2;
    });
  }

  // ---------- 3. find what keeps showing up ----------
  function dominantPhase (list) {
    for (const ph of PHASES) if (list.length && list.filter((s) => has(s, ph)).length / list.length >= 0.6) return ph;
    return null;
  }
  // a setting is only ever raised as a question, and only from swings nothing else explains
  function hypotheses (kind, tod, g) {
    const out = [];
    const clean = g.filter((s) => !explained(s));
    const night = tod === 'night' || tod === 'morning';
    const add = (key, list) => {
      if (list.length >= EARLY && list.length / g.length >= 0.5) out.push({ key, k: list.length, n: g.length, text: HYP[key][0], alt: HYP[key][1], phase: dominantPhase(list) });
    };
    const inRange = (s) => s.meal && s.meal.pre != null && s.meal.pre >= LO && s.meal.pre <= HI;
    if (kind === 'spike') {
      add('icr_weak', clean.filter((s) => s.meal && s.meal.units > 0 && inRange(s)));
      add('isf_weak', clean.filter((s) => !s.meal && s.corr));
      add(night ? 'basal_low' : 'unlogged', clean.filter((s) => !s.meal && !s.corr));
    } else {
      add('icr_strong', clean.filter((s) => s.meal && s.meal.units > 0));
      add('isf_strong', clean.filter((s) => !s.meal && s.corr));
      add('basal_high', clean.filter((s) => !s.meal && !s.corr));
    }
    return out;
  }
  // swings: [{kind, tod, flags, tags, meal, corr, start, ...}] -> groups by direction x time of day, most swings first
  function analyze (swings, o) {
    const minN = (o && o.minN) || EARLY;
    const kinds = { spike: [], dip: [] };
    swings.forEach((s) => { if (kinds[s.kind]) kinds[s.kind].push(s); });
    const groups = [];
    for (const kind of ['spike', 'dip']) {
      const all = kinds[kind];
      for (const tod of Array.from(new Set(all.map((s) => s.tod)))) {
        const g = all.filter((s) => s.tod === tod), rest = all.filter((s) => s.tod !== tod);
        if (g.length < minN) continue;
        const keys = new Set();
        g.forEach((s) => keysOf(s).forEach((k) => keys.add(k)));
        const contrib = [], common = [];
        keys.forEach((key) => {
          if (key === 'unknown') return;
          const k = g.filter((s) => has(s, key)).length;
          if (k < 2) return;
          const inR = k / g.length, outR = rest.length >= minN ? rest.filter((s) => has(s, key)).length / rest.length : null;
          if (outR != null && inR >= 0.5 && outR >= 0.5) common.push({ key, k }); // true of most of your swings, so it does not tell them apart
          else if (inR >= 0.4 && (outR == null || inR >= outR + 0.15)) contrib.push({ key, k });
        });
        contrib.sort((a, b) => b.k - a.k);
        common.sort((a, b) => b.k - a.k);
        groups.push({ kind, tod, n: g.length, contrib, common, unexplained: g.filter((s) => !explained(s)).length, hyp: hypotheses(kind, tod, g),
          swings: g.slice().sort((a, b) => b.start - a.start), conf: g.length >= STEADY ? 'steady' : g.length >= FAIR ? 'building' : 'early' });
      }
    }
    groups.sort((a, b) => b.n - a.n);
    return { groups, n: swings.length, spikes: kinds.spike.length, dips: kinds.dip.length };
  }
  const CONF = { early: 'early signal', building: 'building', steady: 'steady pattern' };

  // ---------- 4. before vs after a change ----------
  function parseWin (txt) {
    const m = String(txt || '').match(/(\d{1,2}):\d{2}\s*[–-]\s*(\d{1,2}):\d{2}/);
    return m ? [Number(m[1]), Number(m[2])] : null; // null = all day
  }
  const hourOf = (t) => { const d = new Date(t); return d.getHours() + d.getMinutes() / 60; };
  function compare (before, after, o) {
    o = o || {};
    const inWin = (s) => !o.win || (hourOf(s.start) >= o.win[0] && hourOf(s.start) < o.win[1]);
    const per = (list, kind, days) => (days > 0 ? list.filter((s) => s.kind === kind && inWin(s)).length / days : null);
    const dB = o.daysBefore || 0, dA = o.daysAfter || 0;
    return {
      spike: { before: per(before, 'spike', dB), after: per(after, 'spike', dA) },
      dip: { before: per(before, 'dip', dB), after: per(after, 'dip', dA) },
      daysBefore: dB, daysAfter: dA,
      conf: dA < 3 ? 'tooearly' : dA < 7 ? 'early' : 'fair',
    };
  }
  const CMP_CONF = {
    tooearly: 'Too early to call: under 3 days of data since the change.',
    early: 'Early signal only: one stressful day, a short sleep or a different week can swing this.',
    fair: 'A fairer read after a week or more, though other things in your life changed too.',
  };
  // what to save with a setting change so you can see why you made it later
  function compact (a, days) {
    return { at: Date.now(), days, spikes: a.spikes, dips: a.dips,
      groups: a.groups.slice(0, 4).map((g) => ({ kind: g.kind, tod: g.tod, n: g.n, unexplained: g.unexplained, top: g.contrib.slice(0, 3).map((c) => [c.key, c.k]), hyp: g.hyp.map((h) => h.key) })) };
  }

  const API = { detect, contextFor, flagLines, analyze, hypotheses, compare, compact, parseWin, keysOf, labelOf, AUTO, PICK, PICKS, TOD, TOD_HOURS, HYP, CONF, CMP_CONF, todOf };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;

  // =====================================================================
  // Everything below needs the app (browser only)
  // =====================================================================
  const C = root.CGMHubCore;
  if (!C) return;
  const { $, el } = C;
  let chg = []; // settings changes, refreshed on every scan
  const cache = new Map();

  const dayKeyOf = (t) => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  function cycleFn () {
    try {
      const F = root.CGMHubFeatures;
      const m = F.cycleModel();
      if (!m.cycles.length) return null;
      return (t) => { const p = F.phaseAt(t, m); return p ? { phase: p.phase, day: p.cycleDay } : null; };
    } catch (e) { return null; }
  }
  function healthFn (list) {
    const m = new Map();
    (list || []).forEach((s) => m.set(s.day, s));
    const H = root.CGMHubHealth;
    return (t) => { const k = dayKeyOf(t); return m.get(k) || (H && H.cachedDay ? H.cachedDay(k) : null); };
  }
  function makeEnv (trs, series, health) {
    const asc = trs.slice().sort((a, b) => a.t - b.t);
    return { trs: asc, series: series.slice().sort((a, b) => a.t - b.t), isBasal: C.isBasal, cycle: cycleFn(), health: healthFn(health), changes: chg,
      foods: asc.filter(isFood), doses: asc.filter((x) => x.insulin > 0 && !C.isBasal(x)) };
  }
  // what you tagged: this phone's own notes plus the 🏷️ notes saved in Nightscout (so other devices count too)
  function tagRecords (trs) {
    const recs = [];
    const J = root.CGMHubJourney && root.CGMHubJourney.state;
    ((J && J.tags) || []).forEach((t) => recs.push({ id: t.id, t: t.t, kind: t.kind, tag: t.tag }));
    trs.forEach((x) => {
      const r = x.raw || {};
      const tags = Array.isArray(r.ctxTags) ? r.ctxTags : r.ctxTag ? [r.ctxTag] : null;
      if (tags && r.ctxFor) tags.forEach((tg) => recs.push({ t: x.t, kind: r.ctxFor, tag: tg }));
    });
    return recs;
  }
  const matches = (sw, r) => r.kind === sw.kind && (r.id === sw.id || Math.abs(r.t - sw.t) <= 30 * MIN || Math.abs(r.t - sw.start) <= 30 * MIN);

  // every swing in the last `days` days, each with its context and your tags
  async function scan (days, force) {
    const I = root.CGMHubInsights;
    if (!I) return [];
    const key = days + '|' + (C.S.url || '') + '|' + (C.S.demo ? 'd' : '');
    const hit = cache.get(key);
    if (hit && !force && Date.now() - hit.at < 10 * MIN) return hit.list;
    const b = Date.now(), a = b - days * DAY;
    const d = await I.loadData(a - DAY, b); // a day of lead-in so the first swings have a meal before them
    let health = [];
    try { const H = root.CGMHubHealth; if (H && H.load) health = await H.load(a - DAY, b); } catch (e) { /* no health data */ }
    try { if (root.CGMHubChanges) chg = await root.CGMHubChanges.list(); } catch (e) { /* offline */ }
    const env = makeEnv(d.trs, d.series, health);
    const recs = tagRecords(d.trs);
    const list = detect(env.series).filter((s) => s.start >= a).map((s) => {
      const ctx = contextFor(s, env);
      const mine = recs.filter((r) => matches(s, r));
      return Object.assign({}, s, ctx, { tags: Array.from(new Set(mine.map((r) => r.tag))), reviewed: mine.length > 0 });
    });
    cache.set(key, { at: Date.now(), list });
    return list;
  }
  // the live version for the lab: only what is already in memory, no waiting
  function liveContext (sw) {
    const env = makeEnv(C.treatments, C.entries.filter((e) => Date.now() - e.t < 36 * HOUR), []);
    return contextFor(sw, env);
  }
  const bust = () => cache.clear();
  async function packet () { return compact(analyze(await scan(14, true)), 14); }

  // ---------- UI helpers ----------
  const glance = (g) => (g.kind === 'spike' ? '📈 Spikes' : '📉 Dips') + ' · ' + TOD[g.tod].replace(/^\S+\s/, '') + ' (' + g.n + ')';
  const keyChip = (key, k, n) => { const l = labelOf(key); return l[0] + ' ' + l[1] + ' ' + k + (n ? '/' + n : ''); };
  const when = (t) => new Date(t).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) + ' ' + C.clockTime(t);
  function exampleRow (s) {
    const bits = (s.flags || []).map((k) => labelOf(k)[0]).concat((s.tags || []).filter((k) => k !== 'unknown').map((k) => labelOf(k)[0]));
    const row = el('div', 'why-ex small');
    row.appendChild(el('span', null, (s.kind === 'spike' ? '📈 ' : '📉 ') + C.fmtBG(s.mg) + ' · ' + when(s.start)));
    row.appendChild(el('span', 'muted', ' ' + (bits.length ? bits.join(' ') : '(nothing noted)')));
    return row;
  }
  function groupCard (g, withExamples, max) {
    const box = el('div', 'why-group');
    const head = el('div', 'why-head');
    head.appendChild(el('b', null, glance(g)));
    head.appendChild(el('span', 'muted small', CONF[g.conf]));
    box.appendChild(head);
    if (g.contrib.length) box.appendChild(el('div', 'small', 'Showed up with: ' + g.contrib.slice(0, 4).map((c) => keyChip(c.key, c.k, g.n)).join(' · ')));
    else box.appendChild(el('div', 'small muted', 'No single thing stands out yet.'));
    if (g.common.length) box.appendChild(el('div', 'muted small', 'True of most of your swings, so it does not tell them apart: ' + g.common.slice(0, 3).map((c) => labelOf(c.key)[0] + ' ' + labelOf(c.key)[1]).join(', ')));
    if (g.unexplained) box.appendChild(el('div', 'muted small', g.unexplained + ' of ' + g.n + ' had nothing I could point to.'));
    for (const h of g.hyp) {
      const ph = h.phase ? ' Most were in your ' + labelOf(h.phase)[1].toLowerCase() + ', so it may be cycle-related instead.' : '';
      box.appendChild(el('div', 'why-hyp small', '💡 Possible: ' + h.text.toLowerCase() + ' (' + h.k + ' of ' + h.n + ' with nothing else going on). ' + h.alt + ph + ' Worth raising with your care team.'));
    }
    if (withExamples) {
      const d = el('details', 'why-more');
      d.appendChild(el('summary', null, 'Examples (' + Math.min(g.swings.length, max || 6) + ')'));
      g.swings.slice(0, max || 6).forEach((s) => d.appendChild(exampleRow(s)));
      box.appendChild(d);
    }
    return box;
  }

  // ---------- Trends: 🔬 Why it happens ----------
  const st = { days: 14, tok: 0 };
  async function renderTrends () {
    const box = $('why-card');
    if (!box) return;
    const tok = ++st.tok;
    box.textContent = '';
    const head = el('div', 'card-head'); head.appendChild(el('h2', null, '🔬 Why it happens'));
    const chips = el('div', 'chips why-days');
    [14, 30, 60].forEach((n) => { const c = el('button', 'chip' + (st.days === n ? ' on' : ''), n + ' d'); c.type = 'button'; c.addEventListener('click', () => { st.days = n; renderTrends(); }); chips.appendChild(c); });
    head.appendChild(chips); box.appendChild(head);
    const body = el('div'); body.appendChild(el('p', 'muted small', 'Looking through your last ' + st.days + ' days…')); box.appendChild(body);
    let list;
    try { list = await scan(st.days); } catch (e) { if (tok === st.tok) { body.textContent = ''; body.appendChild(el('p', 'muted small', 'Couldn’t load your data (offline?).')); } return; }
    if (tok !== st.tok) return;
    body.textContent = '';
    const a = analyze(list);
    if (!list.length) { body.appendChild(el('p', 'muted small', 'No spikes or dips in this window. Nothing to explain.')); return; }
    const tagged = list.filter((s) => s.reviewed).length;
    body.appendChild(el('p', 'muted small', a.spikes + ' spike' + (a.spikes === 1 ? '' : 's') + ' and ' + a.dips + ' dip' + (a.dips === 1 ? '' : 's') + ' in ' + st.days + ' days. The app noted cycle, meals, bolus timing, insulin, exercise and sleep itself' + (tagged ? '; ' + tagged + ' also have your own tags' : '') + '.'));
    if (!a.groups.length) body.appendChild(el('p', 'small', 'Not enough in any one time of day yet. Patterns need at least ' + EARLY + ' spikes or dips at a similar time.'));
    a.groups.slice(0, 3).forEach((g) => body.appendChild(groupCard(g, true)));
    if (a.groups.length > 3) {
      const d = el('details', 'why-more'); d.appendChild(el('summary', null, 'More patterns (' + (a.groups.length - 3) + ')'));
      a.groups.slice(3).forEach((g) => d.appendChild(groupCard(g, true)));
      body.appendChild(d);
    }
    body.appendChild(el('p', 'muted small', 'These are patterns, not diagnoses. Anything about doses or settings is a question for your care team. Small counts can be a coincidence.'));
  }

  // ---------- Setting-change form: the evidence for the window you are about to change ----------
  const evTok = { n: 0 };
  async function renderEvidence (box, winTxt) {
    if (!box) return;
    const tok = ++evTok.n;
    box.textContent = '';
    box.appendChild(el('p', 'muted small', 'Checking your last 14 days…'));
    let a;
    try { a = analyze(await scan(14)); } catch (e) { box.textContent = ''; return; }
    if (tok !== evTok.n) return;
    box.textContent = '';
    const win = parseWin(winTxt);
    const overlaps = (g) => !win || (TOD_HOURS[g.tod][0] < win[1] && TOD_HOURS[g.tod][1] > win[0]);
    const gs = a.groups.filter(overlaps).slice(0, 3);
    box.appendChild(el('div', 'b small', '🔬 What the last 14 days show' + (win ? ' for ' + String(winTxt) : '')));
    if (!gs.length) { box.appendChild(el('p', 'muted small', 'No pattern yet (needs ' + EARLY + '+ spikes or dips at a similar time). Saving still works, and I will check again after your change.')); return; }
    gs.forEach((g) => box.appendChild(groupCard(g, true, 4)));
    box.appendChild(el('p', 'muted small', 'This gets saved with the change, so you can see later what you were looking at.'));
  }

  // one saved or live group as a sentence (the packet keeps [key, count] pairs, a live group keeps {key, k})
  function lineFor (g) {
    const top = (g.top || g.contrib || []).map((c) => (Array.isArray(c) ? keyChip(c[0], c[1], g.n) : keyChip(c.key, c.k, g.n))).join(' · ');
    const hyp = (g.hyp || []).map((h) => (typeof h === 'string' ? h : h.key)).filter((k) => HYP[k]).map((k) => HYP[k][0].toLowerCase());
    return (g.kind === 'spike' ? '📈 ' : '📉 ') + TOD[g.tod].replace(/^\S+\s/, '') + ' (' + g.n + '): ' + (top || 'no single thing stood out') + (hyp.length ? ' · 💡 ' + hyp.join('; ') : '');
  }
  const evidenceLines = (p) => ((p && p.groups) || []).slice(0, 3).map(lineFor);

  // ---------- Home check after a change: before vs after for that window ----------
  async function renderCompare (box, due) {
    box.textContent = '';
    box.appendChild(el('p', 'muted small', 'Comparing…'));
    const now = Date.now();
    const daysBefore = 14;
    let list;
    try { list = await scan(Math.min(90, Math.ceil((now - due.t) / DAY) + daysBefore + 1)); } catch (e) { box.textContent = ''; box.appendChild(el('p', 'muted small', 'Couldn’t load your data (offline?).')); return; }
    box.textContent = '';
    const win = parseWin(due.win);
    const before = list.filter((s) => s.start >= due.t - daysBefore * DAY && s.start < due.t);
    const after = list.filter((s) => s.start >= due.t);
    const daysAfter = Math.max(0, (now - due.t) / DAY);
    const cmp = compare(before, after, { win, daysBefore, daysAfter });
    const f = (v) => (v == null ? '–' : (Math.round(v * 10) / 10).toString());
    const tbl = el('table', 'boss-tbl');
    const tr = (cells) => { const r = el('tr'); cells.forEach((c, i) => r.appendChild(el(i ? 'td' : 'th', null, c))); return r; };
    tbl.appendChild(tr(['Per day' + (win ? ' (' + due.win + ')' : ''), '14 days before', Math.round(daysAfter * 10) / 10 + ' days after']));
    tbl.appendChild(tr(['📈 Spikes', f(cmp.spike.before), f(cmp.spike.after)]));
    tbl.appendChild(tr(['📉 Dips', f(cmp.dip.before), f(cmp.dip.after)]));
    const wrap = el('div', 'ex-tbl-scroll'); wrap.appendChild(tbl); box.appendChild(wrap);
    box.appendChild(el('p', 'muted small', CMP_CONF[cmp.conf]));
    // what you were looking at when you made the change: the saved packet, or rebuilt from the days before
    const saved = due.raw && due.raw.evidence;
    const gs = saved ? saved.groups.filter((g) => !win || (TOD_HOURS[g.tod][0] < win[1] && TOD_HOURS[g.tod][1] > win[0])) : analyze(before).groups.filter((g) => !win || (TOD_HOURS[g.tod][0] < win[1] && TOD_HOURS[g.tod][1] > win[0]));
    if (gs.length) {
      box.appendChild(el('div', 'b small', 'What you were looking at when you changed it' + (saved ? '' : ' (rebuilt from the days before)')));
      gs.slice(0, 3).forEach((g) => box.appendChild(el('div', 'small', lineFor(g))));
    }
    const ex = before.filter((s) => !win || (hourOf(s.start) >= win[0] && hourOf(s.start) < win[1])).sort((x, y) => y.start - x.start).slice(0, 4);
    if (ex.length) { const d = el('details', 'why-more'); d.appendChild(el('summary', null, 'Examples from before (' + ex.length + ')')); ex.forEach((s) => d.appendChild(exampleRow(s))); box.appendChild(d); }
  }

  C.hooks.view.push((v) => { if (v === 'trends') renderTrends(); });
  root.CGMHubWhy = Object.assign({}, API, { scan, liveContext, bust, packet, renderTrends, renderEvidence, renderCompare, evidenceLines });
})(typeof window !== 'undefined' ? window : globalThis);
