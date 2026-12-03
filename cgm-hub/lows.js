/* CGM Hub: 🥴 Low insights (Trends). Every low from your CGM, with when it happened, what came
 * before it, the symptoms you logged, and how each of your low treats worked: how fast it brought
 * you up, how long until you were back in range, and how often you bounced high after.
 * CGMHubLows.compute() is also used by the doctor report. */
(function () {
  'use strict';
  const C = window.CGMHubCore;
  const I = window.CGMHubInsights;
  if (!C || !I) return;
  const { $, el, MIN, HOUR, DAY } = C;
  const LOW_TREAT = /\b(low|hypo)\b|jelly ?beans?|juice|glucose|dex(tro)?|skittles|gummies|smarties|rockets|candy|sugar tabs?|gatorade|g ?perform/i;
  const TOD = [['night', '🌙 Night', 0, 6], ['morning', '🌅 Morning', 6, 11], ['afternoon', '☀️ Afternoon', 11, 17], ['evening', '🌆 Evening', 17, 24]];
  const CAUSE = {
    meal: '🍽️ A meal bolus (within 4 h)',
    corr: '💧 A correction (within 4 h)',
    exercise: '🏃 Exercise (within 6 h)',
    night: '🌙 Overnight, no recent bolus',
    none: '❓ Nothing logged before it',
  };
  const median = (a) => { a = a.filter((x) => x != null && isFinite(x)); if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const amt = (mg) => (C.mmol() ? (mg / C.MGDL_PER_MMOL).toFixed(1) : String(Math.round(mg)));
  const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
  function lb (s, t) { let a = 0, b = s.length; while (a < b) { const m = (a + b) >> 1; if (s[m].t < t) a = m + 1; else b = m; } return a; }
  function near (s, t, tol) { tol = tol || 10 * MIN; const i = lb(s, t); let best = null, bd = Infinity; for (const j of [i - 1, i]) { if (j < 0 || j >= s.length) continue; const d = Math.abs(s[j].t - t); if (d < bd) { bd = d; best = s[j]; } } return best && bd <= tol ? best.mg : null; }
  const isTreat = (t) => !!(t.raw && t.raw.lowTreat) || (t.carbs > 0 && !(t.insulin > 0) && (t.eventType === 'Carb Correction' || LOW_TREAT.test(t.notes)));
  const todOf = (t) => { const h = new Date(t).getHours(); return (TOD.find((x) => h >= x[2] && h < x[3]) || TOD[0])[0]; };
  const treatName = (t) => {
    const items = t.raw && Array.isArray(t.raw.treats) ? t.raw.treats : [];
    if (items.length === 1) return items[0].name;
    if (items.length > 1) return 'Mixed';
    const m = LOW_TREAT.exec(t.notes || '');
    return m && !/^(low|hypo)$/i.test(m[0]) ? m[0][0].toUpperCase() + m[0].slice(1).toLowerCase() : 'Other carbs';
  };

  // ---------- the maths ----------
  function compute (series, trs) {
    const L = C.toMg(C.S.low), H = C.toMg(C.S.high);
    const s = series.slice().sort((a, b) => a.t - b.t);
    const t = trs.slice().sort((a, b) => a.t - b.t);
    // low episodes: readings under your low line; back above for 15+ min ends one
    const eps = [];
    let cur = null;
    for (const p of s) {
      if (p.mg < L) {
        if (cur && p.t - cur.last <= 20 * MIN) { cur.last = p.t; cur.n++; if (p.mg < cur.nadir) { cur.nadir = p.mg; cur.nadirAt = p.t; } }
        else { if (cur) eps.push(cur); cur = { start: p.t, last: p.t, n: 1, nadir: p.mg, nadirAt: p.t }; }
      }
    }
    if (cur) eps.push(cur);
    const lows = eps.filter((e) => e.n >= 2 || e.nadir < 54).map((e) => {
      const before = t.filter((x) => x.t < e.start && x.t >= e.start - 6 * HOUR);
      const bolus = before.filter((x) => x.insulin > 0 && !C.isBasal(x) && x.t >= e.start - 4 * HOUR).pop();
      const food = bolus && t.some((x) => x.carbs > 0 && !isTreat(x) && Math.abs(x.t - bolus.t) <= 60 * MIN);
      const ex = before.some((x) => x.eventType === 'Exercise');
      const h = new Date(e.start).getHours();
      const cause = bolus ? (food ? 'meal' : 'corr') : ex ? 'exercise' : h < 6 ? 'night' : 'none';
      const treats = t.filter((x) => isTreat(x) && x.t >= e.start - 20 * MIN && x.t <= e.last + 30 * MIN);
      const sym = [].concat(...treats.map((x) => (x.raw && Array.isArray(x.raw.symptoms) ? x.raw.symptoms : [])));
      return Object.assign(e, { end: e.last + 5 * MIN, dur: e.last - e.start + 5 * MIN, severe: e.nadir < 54, tod: todOf(e.start), cause, bolus, treats, symptoms: sym });
    });
    // each low treat: the rise at 15 / 30 min, time back in range, a bounce high within 2 h
    const used = t.filter(isTreat).map((x) => {
      const nextFood = t.find((y) => y.t > x.t + 10 * MIN && y.carbs > 0 && !isTreat(y));
      const until = Math.min(x.t + 2 * HOUR, nextFood ? nextFood.t : Infinity);
      const pre = x.raw && x.raw.bgAtTreat ? Number(x.raw.bgAtTreat) : near(s, x.t);
      const at15 = near(s, x.t + 15 * MIN), at30 = near(s, x.t + 30 * MIN);
      let back = null, peak = -Infinity;
      for (let i = lb(s, x.t); i < s.length && s[i].t <= until; i++) { if (back == null && s[i].mg >= L && (pre == null || pre < L || s[i].t > x.t)) back = s[i].t - x.t; peak = Math.max(peak, s[i].mg); }
      return { t: x.t, name: treatName(x), carbs: x.carbs, pre, r15: pre != null && at15 != null ? at15 - pre : null, r30: pre != null && at30 != null ? at30 - pre : null, back: pre != null && pre < L ? back : null, bounce: isFinite(peak) ? peak > H : null, raw: x };
    });
    const byTreat = {};
    for (const u of used) (byTreat[u.name] = byTreat[u.name] || []).push(u);
    const treats = Object.entries(byTreat).map(([name, l]) => ({
      name, n: l.length, carbs: median(l.map((u) => u.carbs)), r15: median(l.map((u) => u.r15)), r30: median(l.map((u) => u.r30)),
      back: median(l.map((u) => u.back)), bounce: l.filter((u) => u.bounce).length, bounceOf: l.filter((u) => u.bounce != null).length,
    })).sort((a, b) => b.n - a.n);
    // symptoms
    const symCount = {};
    for (const x of t.filter(isTreat)) for (const y of (x.raw && Array.isArray(x.raw.symptoms) ? x.raw.symptoms : [])) symCount[y] = (symCount[y] || 0) + 1;
    const symptoms = Object.entries(symCount).sort((a, b) => b[1] - a[1]);
    const span = s.length ? Math.max(1, (s[s.length - 1].t - s[0].t) / DAY) : 1;
    const count = (k, v) => lows.filter((l) => l[k] === v).length;
    return {
      lows, used, treats, symptoms, days: span, perWeek: (lows.length / span) * 7,
      severe: lows.filter((l) => l.severe).length, minutes: Math.round(lows.reduce((a, l) => a + l.dur, 0) / MIN),
      treated: lows.filter((l) => l.treats.length).length,
      tod: TOD.map(([k, label]) => [k, label, count('tod', k)]),
      causes: Object.keys(CAUSE).map((k) => [k, CAUSE[k], count('cause', k)]).filter((c) => c[2]).sort((a, b) => b[2] - a[2]),
      grams: median(used.map((u) => u.carbs)), back: median(used.map((u) => u.back)), bounce: used.filter((u) => u.bounce).length,
    };
  }

  // things worth saying (only when they've happened more than once)
  function tips (r) {
    const out = [];
    if (r.bounce >= 2 && r.bounce >= r.used.length / 3) out.push('📈 You went high after ' + r.bounce + ' of ' + r.used.length + ' treatments. Try 15 g, wait the full 15 min, then re-check before having more.');
    if (r.back != null && r.back > 30 * MIN && r.used.length >= 2) out.push('🐢 It usually takes ' + Math.round(r.back / MIN) + ' min to get back in range. Fast sugar (juice, tabs) works quicker than chocolate or anything with fat.');
    const top = r.causes[0];
    if (top && top[2] >= 2 && top[2] >= r.lows.length / 2) {
      if (top[0] === 'meal') out.push('🍽️ Most lows came within 4 h of a meal bolus. Check 🔎 Explore → "Anything that went low" to see which meals.');
      if (top[0] === 'corr') out.push('💧 Most lows came after a correction. Your correction factor (ISF) may be a bit strong. Check 🔎 Explore → Corrections only.');
      if (top[0] === 'night') out.push('🌙 Most lows were overnight with no bolus before them. That usually points to long-acting insulin. Try the 🌙 Basal check tab.');
      if (top[0] === 'exercise') out.push('🏃 Most lows came after exercise. A snack before, or less insulin at the meal before, can help.');
    }
    const night = r.tod.find((x) => x[0] === 'night');
    if (night[2] >= 2 && (!top || top[0] !== 'night')) out.push('🌙 ' + night[2] + ' lows were at night. Keep fast sugar by your bed.');
    if (r.severe >= 2) out.push('🚨 ' + r.severe + ' lows went under ' + C.fmtBG(54) + ' ' + C.unitLabel() + '. Worth mentioning to your care team.');
    return out;
  }

  // ---------- the card ----------
  let days = 14, busy = false;
  async function render () {
    const box = $('lows-body');
    if (!box || busy) return;
    busy = true;
    box.textContent = '';
    const seg = el('div', 'chips ex-chips');
    for (const d of [7, 14, 30, 90]) { const c = el('button', 'chip' + (d === days ? ' on' : ''), d + ' days'); c.type = 'button'; c.addEventListener('click', () => { days = d; render(); }); seg.appendChild(c); }
    box.appendChild(seg);
    const res = el('div'); box.appendChild(res);
    res.appendChild(el('p', 'muted small', 'Looking…'));
    let r;
    try { const d = await I.loadData(Date.now() - days * DAY, Date.now()); r = compute(d.series, d.trs); } catch (e) { res.textContent = ''; res.appendChild(el('p', 'muted', 'Couldn’t load your data (offline?).')); busy = false; return; }
    busy = false;
    res.textContent = '';
    if (!r.lows.length && !r.used.length) { res.appendChild(el('p', 'ok-note', '🎉 No lows in the last ' + days + ' days.')); return; }
    // headline numbers
    const top = el('div', 'nut-chips lows-chips');
    const chip = (v, k) => { const c = el('div', 'nut-chip'); c.appendChild(el('b', null, v)); c.appendChild(el('span', 'muted small', k)); top.appendChild(c); };
    chip(String(r.lows.length), 'lows · ' + (Math.round(r.perWeek * 10) / 10) + '/week');
    chip(r.minutes >= 90 ? (Math.round(r.minutes / 6) / 10) + ' h' : r.minutes + ' min', 'time low');
    chip(String(r.severe), 'under ' + C.fmtBG(54));
    chip(r.grams != null ? Math.round(r.grams) + ' g' : '–', 'usual treat');
    res.appendChild(top);
    for (const tx of tips(r)) res.appendChild(el('p', 'ex-verdict warn', tx));
    // when
    if (r.lows.length) {
      res.appendChild(el('div', 'small b lows-h', 'When'));
      const max = Math.max(1, ...r.tod.map((x) => x[2]));
      for (const [, label, n] of r.tod) {
        const row = el('div', 'lows-bar');
        row.appendChild(el('span', null, label));
        const bar = el('span', 'lows-track'); const fill = el('i'); fill.style.width = (n / max) * 100 + '%'; bar.appendChild(fill); row.appendChild(bar);
        row.appendChild(el('b', null, String(n)));
        res.appendChild(row);
      }
      res.appendChild(el('div', 'small b lows-h', 'What came before'));
      for (const [, label, n] of r.causes) { const row = el('div', 'ex-row'); row.appendChild(el('span', null, label)); row.appendChild(el('b', null, String(n))); res.appendChild(row); }
    }
    // symptoms
    if (r.symptoms.length) {
      res.appendChild(el('div', 'small b lows-h', 'Symptoms you logged'));
      const sc = el('div', 'chips');
      for (const [name, n] of r.symptoms) sc.appendChild(el('span', 'chip static', name + ' ×' + n));
      res.appendChild(sc);
    }
    // treats
    if (r.treats.length) {
      res.appendChild(el('div', 'small b lows-h', 'How your treats worked'));
      const wrap = el('div', 'ex-tbl-scroll lows-scroll');
      const tb = el('table', 'ex-tbl lows-tbl');
      const hr = el('tr'); for (const h of ['Treat', 'Times', 'Carbs', '+15 min', '+30 min', 'Back in range', 'Went high']) hr.appendChild(el('th', null, h));
      tb.appendChild(el('thead')).appendChild(hr);
      const body = el('tbody');
      const sg = (v) => (v == null ? '–' : (v >= 0 ? '+' : '−') + amt(Math.abs(v)));
      for (const x of r.treats) {
        const tr = el('tr');
        [x.name, String(x.n), x.carbs != null ? Math.round(x.carbs) + ' g' : '–', sg(x.r15), sg(x.r30), x.back != null ? Math.round(x.back / MIN) + ' min' : '–', x.bounceOf ? x.bounce + '/' + x.bounceOf : '–'].forEach((v) => tr.appendChild(el('td', null, v)));
        body.appendChild(tr);
      }
      tb.appendChild(body); wrap.appendChild(tb); res.appendChild(wrap);
      res.appendChild(el('p', 'muted small', 'Typical (median) change from when you treated. "Went high" = above ' + C.fmtBG(C.toMg(C.S.high)) + ' within 2 h, before your next meal.'));
    }
    // every low, tap for the chart
    if (r.lows.length) {
      const det = el('details', 'more-det'); det.appendChild(el('summary', null, 'Every low (' + r.lows.length + ') · tap one to see it'));
      const ul = el('ul', 'ob-list');
      for (const l of r.lows.slice().reverse()) {
        const li = el('li', 'lows-item');
        li.appendChild(el('span', 'mm-time', new Date(l.start).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }) + ' ' + C.clockTime(l.start)));
        li.appendChild(el('span', 'grow', (l.severe ? '🚨 ' : '') + C.fmtBG(l.nadir) + ' · ' + Math.round(l.dur / MIN) + ' min · ' + CAUSE[l.cause].replace(/ \(.*\)$/, '').replace(/^\S+\s/, '')));
        li.appendChild(el('span', 'muted small', l.treats.length ? '🍬 ' + Math.round(l.treats.reduce((a, x) => a + x.carbs, 0)) + ' g' : ''));
        li.tabIndex = 0; li.setAttribute('role', 'button');
        const go = () => window.CGMHubMini && window.CGMHubMini.open('Low · ' + C.fmtBG(l.nadir), l.start - 3 * HOUR, Math.min(Date.now(), l.end + 2 * HOUR), { mark: l.start, sub: l.symptoms.length ? l.symptoms.join(', ') : '' });
        li.addEventListener('click', go); li.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
        ul.appendChild(li);
      }
      det.appendChild(ul); res.appendChild(det);
    }
  }

  C.hooks.view.push((v) => { if (v === 'trends') render(); });
  C.hooks.logSaved.push(() => { if (!$('view-trends').hidden) render(); });
  window.CGMHubLows = { compute, tips, render, CAUSE, TOD };
})();
