/* CGM Hub: meal tuner. Reads a meal's spike AND the lows after it together (timing vs amount),
 * offers a few concrete levers (bolus earlier, carb ratio ±1, protein/veggies first, lower-GI swap, a walk),
 * runs ONE as a 7-day experiment (it can change the calculator's ratio for that meal, or pre-pick
 * "eat in 15 min"), then compares before vs during and suggests the next lever if it didn't help.
 * Specific dose numbers are shown only after you confirm your care team is OK with small changes. */
(function () {
  'use strict';
  const C = window.CGMHubCore;
  if (!C) return;
  const { $, el, MIN, HOUR, DAY } = C;
  const SLOT_H = { breakfast: [4, 11], lunch: [11, 16], dinner: [16, 22] };
  const hhmm = (h) => String(h).padStart(2, '0') + ':00';
  const median = (a) => { a = a.filter((x) => x != null && isFinite(x)); if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const amt = (mg) => (C.mmol() ? (Math.abs(mg) / C.MGDL_PER_MMOL).toFixed(1) : String(Math.round(Math.abs(mg)))) + ' ' + C.unitLabel();
  const signed = (mg) => (mg >= 0 ? '+' : '−') + amt(mg);
  const pct = (x) => Math.round(x * 100) + '%';
  const mins = (m) => (m < 60 ? Math.round(m) + ' min' : (m / 60).toFixed(1).replace(/\.0$/, '') + ' h');
  const G = () => window.CGMHubGame;

  // ---------- the numbers for one meal slot ----------
  function profile (list) {
    const n = list.length;
    return {
      n,
      rise: median(list.map((m) => m.rise)),
      peakMin: median(list.map((m) => m.peakMin)),
      lowRate: (() => { const k = list.filter((m) => m.lowKnown !== false); return k.length ? k.filter((m) => m.lowAfter).length / k.length : 0; })(),
      end4: median(list.map((m) => m.end4)),
      pre: median(list.map((m) => m.pre)),
      preShare: n ? list.filter((m) => m.bolusLead != null && m.bolusLead >= 10).length / n : 0,
      hour: median(list.map((m) => { const d = new Date(m.t); return d.getHours() + d.getMinutes() / 60; })),
    };
  }

  // ---------- carb ratio schedule (g of carbs per unit) ----------
  function sched () {
    const S = C.S;
    if (S.sched && Array.isArray(S.sched.ratio) && S.sched.ratio.length) return S.sched.ratio.map((x) => ({ t: x.t, v: Number(x.v) }));
    return S.ratio != null ? [{ t: '00:00', v: Number(S.ratio) }] : [];
  }
  function valAt (list, t) { let v = list.length ? list[0].v : null; for (const x of list) if (x.t <= t) v = x.v; return v; }
  const stepFor = (r) => (r >= 6 ? 1 : 0.5);
  const fmtR = (r) => '1:' + (Math.round(r * 10) / 10);
  // add d to the ratio between a and b (keeps any changes inside the window, shifted by d)
  function shiftWindow (list, a, b, d) {
    const A = hhmm(a), B = b >= 24 ? null : hhmm(b);
    const out = list.filter((x) => x.t < A || (B && x.t >= B));
    out.push({ t: A, v: Math.round((valAt(list, A) + d) * 10) / 10 });
    for (const x of list) if (x.t > A && (!B || x.t < B)) out.push({ t: x.t, v: Math.round((x.v + d) * 10) / 10 });
    if (B && !list.some((x) => x.t === B)) out.push({ t: B, v: valAt(list, B) });
    out.sort((x, y) => x.t.localeCompare(y.t));
    if (!out.length || out[0].t !== '00:00') out.unshift({ t: '00:00', v: valAt(list, '00:00') });
    return out.filter((x, i, arr) => i === 0 || x.v !== arr[i - 1].v);
  }

  // ---------- which levers fit this meal ----------
  function highGiFood (list) {
    const GI = window.CGMHubGI;
    if (!GI) return null;
    const counts = new Map();
    for (const m of list) for (const f of (m.foods.length ? m.foods : [m.name])) {
      const gi = GI.lookup && GI.lookup(f);
      if (gi != null && gi >= 70) counts.set(f, (counts.get(f) || 0) + 1);
    }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    return top && top[1] >= 2 ? top[0] : null;
  }
  function leversFor (slot, p, kind, list, tbr) {
    const r = valAt(sched(), hhmm(Math.floor(p.hour || SLOT_H[slot][0])));
    const st = r ? stepFor(r) : 0;
    const [a, b] = SLOT_H[slot];
    const out = [];
    const pre = p.preShare >= 0.5;
    const timing = {
      key: 'prebolus', icon: '⏱️', goal: 'rise',
      label: pre ? 'Bolus a bit earlier: 20–25 min before' : 'Bolus 15 min before eating',
      why: 'Gives the insulin a head start so the spike is smaller, without adding any insulin.',
      text: `For 7 days, bolus ${pre ? '20–25' : '15'} minutes before ${slot}. CGM Hub will pre-pick “eat in ${pre ? 20 : 15} min” in the Food sheet at ${slot}. If you’re low or dropping, eat right away instead.`,
      min: pre ? 20 : 15,
    };
    const weaker = r && {
      key: 'ratio-', icon: '🧮', goal: 'lows',
      label: `${cap(slot)} carb ratio ${fmtR(r)} → ${fmtR(r + st)}`,
      why: `A little less insulin for the same carbs (${Math.round((1 - r / (r + st)) * 100)}% less), aimed at the lows 2–5 h later.`,
      text: `For 7 days, dose ${slot} at ${fmtR(r + st)} (1 unit per ${Math.round((r + st) * 10) / 10} g) instead of ${fmtR(r)}.`,
      change: { kind: 'ratio', from: r, to: r + st, d: st, a, b },
    };
    const stronger = r && r - st >= 3 && {
      key: 'ratio+', icon: '🧮', goal: 'end',
      label: `${cap(slot)} carb ratio ${fmtR(r)} → ${fmtR(r - st)}`,
      why: `A little more insulin for the same carbs (${Math.round((r / (r - st) - 1) * 100)}% more), aimed at still being high 3–4 h later.`,
      text: `For 7 days, dose ${slot} at ${fmtR(r - st)} (1 unit per ${Math.round((r - st) * 10) / 10} g) instead of ${fmtR(r)}.`,
      change: { kind: 'ratio', from: r, to: r - st, d: -st, a, b },
    };
    const order = { key: 'order', icon: '🥗', goal: 'rise', label: 'Protein or veggies first, carbs last', why: 'Slows how fast the carbs reach your blood, so the peak is lower and later (closer to when insulin peaks).', text: `For 7 days at ${slot}, eat the protein/veggies first and the carbs last (or add some protein if the meal has none).` };
    const food = highGiFood(list);
    const swap = food && { key: 'swap', icon: '🔁', goal: 'rise', label: `Swap “${food}” for a lower-GI option`, why: `“${food}” is high-GI and shows up often at ${slot}. A lower-GI swap (whole grain, add fibre or fat) spikes less.`, text: `For 7 days, swap “${food}” at ${slot} for a lower-GI option.` };
    const walk = { key: 'walk', icon: '🚶', goal: 'rise', label: '10-minute walk after eating', why: 'Muscles use glucose without extra insulin, which blunts the spike.', text: `For 7 days, walk for 10 minutes within 30 minutes after ${slot}.` };
    const noStrong = p.lowRate >= 0.15 || tbr >= 4; // never add insulin when lows are already common
    if (kind === 'combo') out.push(timing, weaker, order, swap, walk);
    else if (kind === 'spike') out.push(timing, order, swap, walk, p.end4 >= 30 && !noStrong ? stronger : null);
    else if (kind === 'spikehigh') out.push(noStrong ? null : stronger, timing, order, swap, walk);
    else if (kind === 'high') out.push(noStrong ? null : stronger, walk);
    else if (kind === 'lows') out.push(weaker, order);
    return out.filter(Boolean);
  }
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const plural = (s) => (/ch$/.test(s) ? s + 'es' : s + 's');

  // ---------- the insight for one meal slot ----------
  function forSlot (slot, list, res) {
    if (!SLOT_H[slot] || list.length < 3) return null;
    const p = profile(list);
    const spike = p.rise >= 63, lows = p.lowRate >= 0.3, endHigh = p.end4 != null && p.end4 >= 45 && p.lowRate < 0.15;
    if (!spike && !lows && !endHigh) return null;
    const kind = spike && lows ? 'combo' : spike && endHigh ? 'spikehigh' : spike ? 'spike' : lows ? 'lows' : 'high';
    const shape = `Typical ${slot}: ${C.fmtBG(p.pre)} → peak ${C.fmtBG(p.pre + p.rise)} at ${mins(p.peakMin)}` + (p.end4 != null ? ` → ${C.fmtBG(p.pre + p.end4)} at 4 h` : '') + ` (${p.n} meals).`;
    const T = {
      combo: [`📈⬇️`, `Spike, then low after ${slot}`, `You rise about ${amt(p.rise)} after ${slot}, and ${pct(p.lowRate)} of the time you go low 2–5 h later.`,
        'These two go together: the food hits before the insulin does (spike), then the insulin keeps working after the food is used up (low). A bigger dose would cut the spike but make the lows worse, so fix the timing first, then the amount.'],
      spike: ['📈', `Big rises after ${slot}`, `You rise about ${amt(p.rise)} after ${slot}, peaking ${mins(p.peakMin)} after eating, but you’re usually back down by 4 h.`,
        'Coming back down on its own means the amount of insulin is about right. The insulin is just late compared with the food.'],
      spikehigh: ['📈', `High after ${slot}, and staying high`, `You rise about ${amt(p.rise)} after ${slot} and are still ${amt(p.end4)} above where you started 4 h later.`,
        'Still being high hours later (without lows) points to a bit too little insulin for this meal, not just timing.'],
      high: ['📈', `Still high hours after ${slot}`, `4 h after ${slot} you’re usually ${amt(p.end4)} above where you started.`, 'Without a big spike or lows, this points to slightly too little insulin for this meal.'],
      lows: ['⬇️', `Lows a few hours after ${slot}`, `${pct(p.lowRate)} of your ${slot} meals were followed by a low 2–5 h later, without a big spike first.`,
        'The meal is covered, and then some: the dose is likely a bit more than this meal needs.'],
    }[kind];
    return {
      id: kind === 'combo' ? 'mealtune' : kind === 'lows' ? 'meallows' : 'mealspike',
      slot, sev: lows ? 3 : 2, icon: T[0], title: T[1], what: T[2] + ' ' + shape,
      why: T[3], profile: p, kind,
      levers: leversFor(slot, p, kind, list, res && res.summary ? res.summary.tbr : 0),
      causes: [T[3]],
      tries: [],
      care: true,
    };
  }

  // ---------- picking a lever ----------
  function tried (slot) {
    const g = G(); if (!g) return {};
    const out = {};
    const past = (g.past || []).concat(g.experiment ? [g.experiment] : []);
    for (const ex of past) if (ex.tune && ex.tune.slot === slot) out[ex.tune.lever] = ex.tune.verdict || (ex.finished ? 'done' : 'running');
    return out;
  }
  const VERDICT = { better: '✅ helped', worse: '⚠️ made it worse', same: '➖ no clear change', done: 'tried', running: '🧪 running now' };
  function renderLevers (host, ins) {
    const box = el('div', 'lever-box');
    host.appendChild(box);
    fillLevers(box, ins);
  }
  function fillLevers (box, ins) {
    box.textContent = '';
    const self = !!C.S.selfAdjust;
    if (ins.why) box.appendChild(el('p', 'small tune-why', '💡 ' + ins.why));
    box.appendChild(el('div', 'ex-kicker', '🧪 PICK ONE THING TO TRY FOR A WEEK'));
    const tr = tried(ins.slot);
    const list = el('div', 'levers');
    let pick = null;
    const go = el('button', 'btn primary slim exp-btn', '🧪 Start this experiment'); go.type = 'button'; go.disabled = true;
    ins.levers.forEach((lv, i) => {
      const row = el('label', 'lever');
      const r = el('input'); r.type = 'radio'; r.name = 'lv-' + ins.slot + '-' + Math.random().toString(36).slice(2, 6);
      const locked = lv.change && !self;
      r.addEventListener('change', () => { pick = lv; go.disabled = false; go.textContent = locked ? '🧪 Start (ask care team about the ratio)' : '🧪 Start: ' + lv.label; });
      row.appendChild(r);
      const mid = el('span', 'lv-mid');
      const t = el('span', 'lv-label', lv.icon + ' ' + (locked ? lv.label.replace(/ 1:[\d.]+ → 1:[\d.]+$/, lv.change.d > 0 ? ' a little weaker' : ' a little stronger') : lv.label));
      if (i === 0) t.appendChild(el('span', 'lv-tag', 'try first'));
      if (tr[lv.key]) t.appendChild(el('span', 'lv-tag tried', VERDICT[tr[lv.key]] || 'tried'));
      mid.appendChild(t);
      mid.appendChild(el('span', 'lv-why', lv.why));
      row.appendChild(mid);
      list.appendChild(row);
    });
    box.appendChild(list);
    if (ins.levers.some((l) => l.change) && !self) {
      const ok = el('label', 'self-ok');
      const cb = el('input'); cb.type = 'checkbox';
      cb.addEventListener('change', () => { C.S.selfAdjust = cb.checked; C.saveSettings(); fillLevers(box, ins); });
      ok.appendChild(cb);
      ok.appendChild(el('span', 'small', ' My care team is OK with me making small dose changes myself (shows exact ratio numbers and lets the calculator use them)'));
      box.appendChild(ok);
    }
    go.addEventListener('click', (e) => { e.stopPropagation(); if (pick) start(ins, pick); });
    box.appendChild(go);
  }

  function start (ins, lv) {
    const g = G();
    if (!g) return;
    const tune = { slot: ins.slot, lever: lv.key, label: lv.label, goal: lv.goal, startedAt: Date.now(), base: ins.profile, min: lv.min || 0 };
    let applied = false;
    if (lv.change && C.S.selfAdjust) {
      const [a, b] = [lv.change.a, lv.change.b];
      if (confirm(`Change the ${ins.slot} carb ratio in CGM Hub’s calculator from ${fmtR(lv.change.from)} to ${fmtR(lv.change.to)} (${hhmm(a)}–${hhmm(b)}) for this experiment?\n\nYou can undo it any time from the experiment card.`)) {
        tune.prevSched = sched();
        C.S.changeNote = 'meal tuner experiment'; C.S.sched = Object.assign({}, C.S.sched || {}, { ratio: shiftWindow(sched(), a, b, lv.change.d) });
        C.saveSettings();
        applied = true;
      }
    }
    tune.change = lv.change || null;
    tune.applied = applied;
    const ok = g.startExperiment({ id: 'tune-' + ins.slot, title: new RegExp(ins.slot, 'i').test(lv.label) ? lv.label : lv.label + ' at ' + ins.slot, icon: lv.icon, experiment: lv.text, tune });
    if (ok === false && applied) { C.S.sched = Object.assign({}, C.S.sched, { ratio: tune.prevSched }); C.saveSettings(); }
  }
  function undo (ex) {
    const t = ex.tune;
    if (!t || !t.applied || !t.prevSched) return;
    C.S.changeNote = 'undid meal tuner change'; C.S.sched = Object.assign({}, C.S.sched || {}, { ratio: t.prevSched });
    C.saveSettings();
    t.applied = false; t.undone = true;
  }

  // ---------- during / after: before vs during for that meal ----------
  async function measure (slot, a, b) {
    const I = window.CGMHubInsights;
    const d = await I.loadData(a, b);
    const res = I.analyze(d.series, d.trs);
    return profile((res.mealList || []).filter((m) => m.slot === slot));
  }
  function verdictOf (goal, b, d) {
    if (d.n < 3 || b.n < 2) return null;
    const lowsUp = d.lowRate - b.lowRate >= 0.2;
    if (goal === 'lows') return d.lowRate <= b.lowRate - 0.2 && (d.rise || 0) - (b.rise || 0) < 25 ? 'better' : lowsUp ? 'worse' : 'same';
    if (goal === 'end') return lowsUp ? 'worse' : (b.end4 || 0) - (d.end4 || 0) >= 25 ? 'better' : 'same';
    return lowsUp ? 'worse' : (b.rise || 0) - (d.rise || 0) >= 15 ? 'better' : (d.rise || 0) - (b.rise || 0) >= 20 ? 'worse' : 'same';
  }
  async function renderProgress (card, ex, save) {
    const t = ex.tune;
    const box = el('div', 'tune-progress');
    card.appendChild(box);
    if (t.change && t.applied) box.appendChild(el('p', 'small', `🧮 The calculator is using ${fmtR(t.change.to)} at ${t.slot} (was ${fmtR(t.change.from)}).`));
    if (t.change && !t.applied && !t.undone && C.S.selfAdjust) {
      const ap = el('button', 'btn slim', `Use ${fmtR(t.change.to)} in the calculator`); ap.type = 'button';
      ap.addEventListener('click', () => { t.prevSched = sched(); C.S.changeNote = 'meal tuner experiment'; C.S.sched = Object.assign({}, C.S.sched || {}, { ratio: shiftWindow(sched(), t.change.a, t.change.b, t.change.d) }); C.saveSettings(); t.applied = true; save(); });
      box.appendChild(ap);
    }
    if (t.lever === 'prebolus') box.appendChild(el('p', 'small', `⏱️ At ${t.slot}, the Food sheet pre-picks “eat in ${t.min || 15} min”.`));
    const wait = el('p', 'muted small', 'Comparing before vs during…'); box.appendChild(wait);
    try {
      const s0 = t.startedAt;
      const [b, d] = await Promise.all([measure(t.slot, s0 - 14 * DAY, s0), measure(t.slot, s0, Math.min(Date.now(), s0 + 7 * DAY))]);
      wait.remove();
      const tbl = el('div', 'tune-table');
      const row = (label, x, y) => { const r = el('div', 'tt-row'); r.append(el('span', null, label), el('span', null, x), el('span', null, '→'), el('span', 'b', y)); tbl.appendChild(r); };
      row(cap(plural(t.slot)), String(b.n), String(d.n));
      row('Rise after', b.rise != null ? amt(b.rise) : '–', d.rise != null ? amt(d.rise) : '–');
      row('Lows 2–5 h after', b.n ? pct(b.lowRate) : '–', d.n ? pct(d.lowRate) : '–');
      row('At 4 h vs start', b.end4 != null ? signed(b.end4) : '–', d.end4 != null ? signed(d.end4) : '–');
      box.appendChild(tbl);
      const v = verdictOf(t.goal, b, d);
      if (!v) { box.appendChild(el('p', 'muted small', `Needs 3+ ${plural(t.slot)} with CGM data to judge (${d.n} so far).`)); return; }
      if (ex.finished && t.verdict !== v) { t.verdict = v; save(); }
      box.appendChild(el('p', 'b', v === 'better' ? '✅ This is helping. Keep it.' : v === 'worse' ? '⚠️ This looks worse. Undo it and try another lever.' : '➖ No clear change yet.' + (ex.finished ? ' Try the next lever.' : ' Keep going.')));
      const btns = el('div', 'tune-btns');
      if (t.applied && (v === 'worse' || ex.finished)) {
        const u = el('button', 'btn slim' + (v === 'worse' ? ' primary' : ''), '↩️ Undo ratio change'); u.type = 'button';
        u.addEventListener('click', () => { undo(ex); save(); });
        btns.appendChild(u);
      }
      if (v !== 'better' || ex.finished) {
        const n = el('button', 'btn slim', v === 'better' ? 'Look for the next thing' : 'Pick another lever'); n.type = 'button';
        n.addEventListener('click', () => C.go('trends'));
        btns.appendChild(n);
      }
      box.appendChild(btns);
    } catch (e) { wait.textContent = 'Couldn’t compare yet (no connection).'; }
  }

  // Food sheet: pre-pick "eat in 15 min" while a timing experiment runs for this meal
  function preBolusFor (date) {
    const g = G(); const ex = g && g.experiment;
    if (!ex || ex.finished || !ex.tune || ex.tune.lever !== 'prebolus') return 0;
    const h = (date || new Date()).getHours();
    const [a, b] = SLOT_H[ex.tune.slot] || [0, 0];
    return h >= a && h < b ? (ex.tune.min || 15) : 0;
  }

  window.CGMHubTune = { forSlot, renderLevers, renderProgress, preBolusFor, undo, shiftWindow, profile };
})();
