/* CGM Hub: the 🥗 Food tab (Lifesum-style daily food diary).
 * Calories ring (goal − eaten + burned), carbs / protein / fat, meals by Breakfast / Lunch / Dinner / Snack
 * with glycemic index and "your spike" from your CGM, activity from Health Connect, and daily wins
 * (water glasses, veggie and fruit servings). Everything is read from / saved to Nightscout. */
(function () {
  'use strict';
  const C = window.CGMHubCore;
  if (!C) return;
  const { $, el, MIN, HOUR, DAY } = C;
  const GI = () => window.CGMHubGI;
  const N = () => window.CGMHubNutrition;
  const MEALS = [['Breakfast', '🥣', [0.2, 0.3], 8], ['Lunch', '🥗', [0.3, 0.4], 12.5], ['Dinner', '🍝', [0.3, 0.4], 18], ['Snack', '🍎', [0.05, 0.1], 15]];
  const WINS = { veg: ['🥦', 'Veggies', 'Veggie serving'], fruit: ['🍎', 'Fruit', 'Fruit serving'] };
  const r1 = (v) => Math.round(v * 10) / 10;
  const dayStart = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

  let day = dayStart(Date.now());
  let data = null, busy = false, again = false;

  const autoGroup = (t) => { const d = new Date(t); const h = d.getHours() + d.getMinutes() / 60; return h >= 4 && h < 10.5 ? 'Breakfast' : h >= 11 && h < 15 ? 'Lunch' : h >= 17 && h < 21.5 ? 'Dinner' : 'Snack'; };
  const kcalOf = (t) => { const r = t.raw || {}; return Number(r.calories) || (r.nutrients && Number(r.nutrients.kcal)) || null; };

  async function load () {
    const a = day, b = day + DAY;
    let raw = [];
    if (C.S.demo) raw = C.treatments.map((t) => Object.assign({ created_at: new Date(t.t).toISOString() }, t.raw || {}));
    else if (C.S.url && C.S.token) raw = await C.apiGet('/api/v1/treatments.json', { 'find[created_at][$gte]': new Date(a).toISOString(), 'find[created_at][$lt]': new Date(b).toISOString(), count: '500' });
    const inDay = (d) => { const ms = Date.parse(d.created_at); return ms >= a && ms < b; };
    raw = raw.filter(inDay);
    const trs = C.normTreatments(raw);
    let health = null;
    try { const H = window.CGMHubHealth; if (H) { const list = await H.load(a, a + HOUR); health = list.find((s) => s.d0 === a && s.eventType === 'Health Summary') || null; } } catch (e) { /* no health data */ }
    const wins = { veg: [], fruit: [] };
    for (const d of raw) if (d.eventType === 'Daily Win' && wins[d.win]) wins[d.win].push(d);
    return { trs, wins, health };
  }

  function goals () {
    const T = N() ? N().targets() : {};
    const kcal = T.kcal || Number(C.S.kcalGoal) || 2000;
    return { kcal, carbs: T.carbs || Math.round((kcal * 0.45) / 4), protein: T.protein || Math.round((kcal * 0.2) / 4), fat: T.fat || Math.round((kcal * 0.35) / 9) };
  }

  // ---------- ring ----------
  function ring (eaten, burned, goal) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('viewBox', '0 0 200 150'); svg.setAttribute('class', 'ft-ring'); svg.setAttribute('aria-hidden', 'true');
    const R = 80, cx = 100, cy = 92, start = 150, sweep = 240;
    const pt = (deg) => [cx + R * Math.cos((deg * Math.PI) / 180), cy + R * Math.sin((deg * Math.PI) / 180)];
    const arc = (from, to, cls) => {
      const [x1, y1] = pt(from), [x2, y2] = pt(to);
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', `M ${x1} ${y1} A ${R} ${R} 0 ${to - from > 180 ? 1 : 0} 1 ${x2} ${y2}`);
      p.setAttribute('class', cls); svg.appendChild(p);
    };
    arc(start, start + sweep, 'ft-track');
    const frac = Math.max(0, Math.min(1, eaten / Math.max(1, goal + burned)));
    if (frac > 0.002) arc(start, start + sweep * frac, eaten > goal + burned ? 'ft-fill over' : 'ft-fill');
    return svg;
  }

  // ---------- render ----------
  async function render () {
    if ($('view-food').hidden) return;
    if (busy) { again = true; return; }
    busy = true;
    const today = dayStart(Date.now());
    $('ft-label').textContent = day === today ? 'Today, ' + new Date(day).toLocaleDateString([], { day: 'numeric', month: 'short' }) : new Date(day).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
    $('ft-next').disabled = day >= today;
    try { data = await load(); } catch (e) { $('ft-msg').hidden = false; $('ft-msg').textContent = e.message || String(e); busy = false; return; }
    $('ft-msg').hidden = true;
    busy = false;
    if (again) { again = false; render(); return; }
    draw();
  }

  function draw () {
    const { trs, wins, health } = data;
    const G = goals();
    const isLowTreat = (t) => !!(t.raw && t.raw.lowTreat);
    const lowLogs = trs.filter(isLowTreat).sort((a, b) => a.t - b.t);
    const foodLogs = trs.filter((t) => (t.carbs > 0 || kcalOf(t)) && !isLowTreat(t));
    let kcal = 0, carbs = 0, protein = 0, fat = 0, unknownKcal = 0;
    const eaten = foodLogs.concat(lowLogs.filter((t) => t.carbs > 0)); // low treats are food too: they count toward the day
    for (const t of eaten) {
      const k = kcalOf(t); if (k) kcal += k; else unknownKcal++;
      carbs += t.carbs; protein += Number(t.protein) || 0; fat += Number(t.fat) || 0;
    }
    const burned = health && health.activeKcal ? Math.round(health.activeKcal) : 0;

    // summary
    const top = $('ft-top'); top.textContent = '';
    const side = (label, v) => { const d = el('div', 'ft-side'); d.appendChild(el('div', 'ft-side-l', label)); d.appendChild(el('div', 'ft-side-v', String(v))); return d; };
    const mid = el('div', 'ft-mid');
    const center = el('div', 'ft-center');
    const net = !N() || N().carbMode() === 'net';
    const carbGoal = Math.round(G.carbs - (net ? ((N() && N().targets().fiber) || 25) : 0));
    const fiber = eaten.reduce((a, t) => a + (Number(t.fiber) || (t.nutrients && Number(t.nutrients.fiber)) || 0), 0);
    const insulin = trs.filter((t) => t.insulin > 0 && !C.isBasal(t)).reduce((a, t) => a + t.insulin, 0);
    if (C.S.foodFocus === 'calories') {
      mid.appendChild(ring(kcal, burned, G.kcal));
      const left = Math.round(G.kcal - kcal + burned);
      center.appendChild(el('div', 'ft-c-l', left >= 0 ? 'Remaining' : 'Over'));
      center.appendChild(el('div', 'ft-c-v', String(Math.abs(left))));
      center.appendChild(el('div', 'ft-c-g', 'Goal ' + G.kcal + ' kcal'));
      mid.appendChild(center);
      top.append(side('Eaten', Math.round(kcal)), mid, side('Burned', burned));
      if (unknownKcal) top.appendChild(el('div', 'muted small ft-note', unknownKcal + ' log' + (unknownKcal === 1 ? '' : 's') + ' without calories (typed by hand) aren’t in the ring.'));
    } else {
      // carbs first: what matters for glucose; calories are a small line
      mid.appendChild(ring(carbs, 0, carbGoal));
      center.appendChild(el('div', 'ft-c-l', net ? 'Net carbs' : 'Carbs'));
      center.appendChild(el('div', 'ft-c-v', String(Math.round(carbs))));
      center.lastChild.appendChild(el('small', 'ft-unit', 'g'));
      center.appendChild(el('div', 'ft-c-g', 'of ' + carbGoal + ' g'));
      mid.appendChild(center);
      top.append(side('🥦 Fibre', Math.round(fiber) + ' g'), mid, side('💉 Rapid', Math.round(insulin * 10) / 10 + ' u'));
      top.appendChild(el('div', 'muted small ft-note', '🔥 ' + Math.round(kcal) + ' kcal eaten' + (burned ? ' · ' + burned + ' burned' : '') + (unknownKcal ? ' · ' + unknownKcal + ' log' + (unknownKcal === 1 ? '' : 's') + ' without calories' : '')));
    }

    // macros
    const mac = $('ft-macros'); mac.textContent = '';
    const macros = C.S.foodFocus === 'calories'
      ? [[net ? 'Net carbs' : 'Carbs', carbs, carbGoal, 'c'], ['Protein', protein, G.protein, 'p'], ['Fat', fat, G.fat, 'f']]
      : [['Protein', protein, G.protein, 'p'], ['Fat', fat, G.fat, 'f'], ['Fibre', fiber, (N() && N().targets().fiber) || 25, 'c']];
    macros.forEach(([l, v, g, cls]) => {
      const card = el('div', 'ft-mac');
      card.appendChild(el('div', 'ft-mac-l', l));
      card.appendChild(el('div', 'ft-mac-v', Math.round(v) + ' / ' + Math.round(g) + ' g'));
      const bar = el('div', 'ft-bar ' + cls); const f = el('span'); f.style.width = Math.min(100, (v / Math.max(1, g)) * 100) + '%'; bar.appendChild(f); card.appendChild(bar);
      mac.appendChild(card);
    });

    // highlighted nutrients (tap for details / daily report)
    if (window.CGMHubNutReport && $('ft-nutri')) window.CGMHubNutReport.renderHighlights($('ft-nutri'), eaten);

    // meals
    const ml = $('ft-meals'); ml.textContent = '';
    let dayGl = 0;
    const loose = foodLogs.filter((t) => t.raw && t.raw.timeUnknown);
    const timed = foodLogs.filter((t) => !(t.raw && t.raw.timeUnknown));
    const groups = MEALS.map((m) => m.concat([timed.filter((t) => ((t.raw && t.raw.mealGroup) || autoGroup(t.t)) === m[0])]));
    if (loose.length) groups.push(['From Cronometer (no time)', '📥', null, null, loose]);
    for (const [name, icon, range, , list] of groups) {
      const lo = range ? range[0] : 0, hi = range ? range[1] : 0;
      const logs = list.slice().sort((a, b) => a.t - b.t);
      const mk = logs.reduce((s, t) => s + (kcalOf(t) || 0), 0);
      const card = el('div', 'ft-meal');
      const head = el('div', 'ft-meal-head');
      head.appendChild(el('span', 'ft-meal-ic', icon));
      const ht = el('div', 'grow');
      ht.appendChild(el('div', 'ft-meal-name', name));
      if (!range) ht.appendChild(el('div', 'muted small', 'Cronometer didn’t save times for these. Turn on timestamps in Cronometer to sort them into meals.'));
      ht.appendChild(el('div', 'muted small', logs.length ? Math.round(mk) + ' kcal · ' + Math.round(logs.reduce((s, t) => s + t.carbs, 0)) + ' g carbs' : 'Recommended ' + Math.round(G.kcal * lo) + '–' + Math.round(G.kcal * hi) + ' kcal'));
      head.appendChild(ht);
      if (range) {
        const add = el('button', 'ft-add', '+'); add.type = 'button'; add.setAttribute('aria-label', 'Add to ' + name);
        add.addEventListener('click', () => openFood(name));
        head.appendChild(add);
      }
      card.appendChild(head);
      for (const t of logs) {
        const foods = Array.isArray(t.raw && t.raw.foods) && t.raw.foods.length ? t.raw.foods : [{ name: t.notes || 'Food', carbs: t.carbs, kcal: kcalOf(t) }];
        const mg = GI() ? GI().forMeal(foods) : null;
        if (mg) dayGl += mg.gl;
        const entry = el('div', 'ft-entry');
        const eh = el('div', 'ft-entry-head');
        eh.appendChild(el('span', 'muted small', (t.raw && t.raw.timeUnknown ? 'No time' : C.clockTime(t.t)) + (t.raw && t.raw.timeUnknown && t.insulin ? ' · 💉 ' + r1(t.insulin) + ' u' : '') + (/cronometer/i.test(t.enteredBy) ? ' · from Cronometer' : '')));
        if (mg && mg.gl) { const c = el('span', 'gi-chip gi-' + mg.glBand, 'Meal GL ' + mg.gl); c.title = 'Glycemic load of this meal (' + mg.glBand + ')'; eh.appendChild(c); }
        const ed = el('button', 'ft-edit', '✏️'); ed.type = 'button'; ed.setAttribute('aria-label', 'Edit or delete this entry');
        ed.addEventListener('click', (e) => { e.stopPropagation(); if (window.CGMHubEdit) window.CGMHubEdit.open(t); });
        const F = window.CGMHubFeatures;
        if (F && F.saveMeal && t.carbs > 0) {
          const sv = el('button', 'ft-edit', '⭐'); sv.type = 'button'; sv.setAttribute('aria-label', 'Save as a meal to repeat');
          sv.addEventListener('click', (e) => {
            e.stopPropagation();
            const name = (prompt('Save as a meal you can repeat. Name it:', (t.notes || '').slice(0, 40)) || '').trim();
            if (!name) return;
            F.saveMeal(name, F.mealFromLog(t), Math.round(t.carbs));
            toast('⭐ Saved “' + name + '”: find it under 🍱 Meals');
          });
          eh.appendChild(sv);
        }
        eh.appendChild(ed);
        entry.appendChild(eh);
        for (const f of foods) {
          const row = el('div', 'ft-food');
          const fm = el('div', 'grow');
          fm.appendChild(el('div', 'ft-food-n', f.name || 'Food'));
          row.appendChild(fm);
          const chip = GI() ? GI().chip(el, GI().forFood(f.name, Number(f.carbs) || 0)) : null;
          if (chip) row.appendChild(chip);
          row.appendChild(el('div', 'ft-food-k', (f.kcal ? Math.round(f.kcal) + ' kcal' : Math.round(Number(f.carbs) || 0) + ' g')));
          entry.appendChild(row);
        }
        C.tappable(entry, t);
        holdToMove(entry, t);
        card.appendChild(entry);
        // after the last log of a meal (logs within 45 min count as one meal): glucose before → 1 h → 2 h → 4 h
        const ci = logs.indexOf(t), nx = logs[ci + 1];
        if (!(t.raw && t.raw.timeUnknown) && (!nx || nx.t - t.t > 45 * MIN)) {
          let s0 = ci; while (s0 > 0 && t.t - logs[s0 - 1].t <= 45 * MIN) s0--;
          const tl = timeline(logs.slice(s0, ci + 1), trs);
          if (tl) card.appendChild(tl);
        }
      }
      ml.appendChild(card);
    }

    // 🥴 lows of the day, kept apart from meals
    if (lowLogs.length) {
      const card = el('div', 'ft-meal ft-lows');
      const head = el('div', 'ft-meal-head');
      head.appendChild(el('span', 'ft-meal-ic', '🥴'));
      const ht = el('div', 'grow');
      ht.appendChild(el('div', 'ft-meal-name', 'Lows'));
      const g = lowLogs.reduce((s2, t) => s2 + (t.carbs || 0), 0);
      ht.appendChild(el('div', 'muted small', lowLogs.length + ' low' + (lowLogs.length === 1 ? '' : 's') + ' · ' + Math.round(g) + ' g fast carbs (not counted as food)'));
      head.appendChild(ht);
      card.appendChild(head);
      for (const t of lowLogs) {
        const r = t.raw || {};
        const row = el('div', 'ft-entry');
        const eh = el('div', 'ft-entry-head');
        eh.appendChild(el('span', 'muted small', C.clockTime(t.t) + (r.bgAtTreat ? ' · at ' + C.fmtBG(r.bgAtTreat) : '')));
        const ed = el('button', 'ft-edit', '✏️'); ed.type = 'button'; ed.setAttribute('aria-label', 'Edit or delete');
        ed.addEventListener('click', (e) => { e.stopPropagation(); if (window.CGMHubEdit) window.CGMHubEdit.open(t); });
        eh.appendChild(ed);
        row.appendChild(eh);
        const what = (Array.isArray(r.treats) && r.treats.length ? r.treats.map((i) => i.name + (i.n > 1 ? ' ×' + i.n : '')).join(' + ') : t.carbs ? 'Fast carbs' : 'Low (no treatment logged)');
        const fr = el('div', 'ft-food'); fr.appendChild(el('div', 'grow ft-food-n', '🍬 ' + what)); fr.appendChild(el('div', 'ft-food-k', t.carbs ? Math.round(t.carbs) + ' g' : '')); row.appendChild(fr);
        if (Array.isArray(r.symptoms) && r.symptoms.length) row.appendChild(el('div', 'muted small lt-syms', r.symptoms.join(' · ')));
        C.tappable(row, t);
        card.appendChild(row);
        const tl = !r.timeUnknown && t.carbs ? timeline([t], trs) : null;
        if (tl) card.appendChild(tl);
      }
      ml.appendChild(card);
    }

    // glycemic load of the day
    const gb = $('ft-gi'); gb.textContent = '';
    const head = el('div', 'ft-gi-head');
    head.appendChild(el('b', null, '🍬 Glycemic load today'));
    head.appendChild(el('span', 'gi-chip gi-' + (dayGl < 80 ? 'low' : dayGl < 120 ? 'medium' : 'high'), String(Math.round(dayGl))));
    gb.appendChild(head);
    gb.appendChild(el('p', 'muted small', dayGl ? (dayGl < 80 ? 'A gentle day for your glucose so far.' : dayGl < 120 ? 'A medium day. Pairing carbs with protein, fat or fibre softens spikes.' : 'A high-GL day. Expect bigger rises; protein or veggies first and a short walk after meals can help.') : 'Log food to see how quickly your meals tend to raise glucose.'));
    const det = el('details', 'ft-gi-more');
    det.appendChild(el('summary', null, 'What do GI, GL and “your spike” mean?'));
    const ul = el('ul', 'ft-gi-list');
    ['GI (glycemic index): how fast a food’s carbs raise glucose. Low ≤ 55, medium 56–69, high ≥ 70.',
      'GL (glycemic load): GI × carbs in your portion ÷ 100. Low < 10, medium 10–19, high 20+. A big portion of a low-GI food can still be a high load.',
      '📈 Your spike: what your CGM actually did in the 3 hours after that meal. This beats any table, because everyone responds differently.',
      'Higher-GI meals often rise faster than rapid insulin starts working. Pre-bolus timing is worth talking over with your diabetes team.',
      'Easy softeners: eat protein or veggies first, add fibre or fat, choose less-processed versions, or take a short walk after.',
      'GI values are approximate, from international GI tables, and matched by food name.'].forEach((t) => ul.appendChild(el('li', null, t)));
    det.appendChild(ul);
    gb.appendChild(det);

    // activity
    const act = $('ft-activity'); act.textContent = '';
    if (health) {
      act.appendChild(el('div', 'ft-act-big', (burned || 0) + ' kcal burned'));
      const rows = [['👟 Steps', (health.steps || 0).toLocaleString()], ['🏋️ Workouts', (health.exerciseMin || 0) + ' min']];
      for (const [l, v] of rows) { const r = el('div', 'ft-act-row'); r.appendChild(el('span', null, l)); r.appendChild(el('b', null, v)); act.appendChild(r); }
      act.appendChild(el('div', 'muted small', 'Tracked via Health Connect'));
    } else act.appendChild(el('p', 'muted small', 'Connect Health Connect in Settings (CGM Hub app) to see steps and calories burned here.'));

    // daily wins
    renderWins(trs, wins);
  }

  // ---------- daily wins ----------
  // the whole meal at a glance: glucose when you ate, insulin, then 1 h, 2 h and 4 h later
  const near = (when, win) => C.entries.reduce((b, e) => (Math.abs(e.t - when) <= win && (!b || Math.abs(e.t - when) < Math.abs(b.t - when)) ? e : b), null);
  function timeline (meal, trs) {
    const t0 = meal[0].t;
    // insulin on the meal logs, plus rapid doses logged on their own from 30 min before to 90 min after
    const extra = trs.filter((x) => !meal.includes(x) && x.insulin > 0 && !(x.carbs > 0) && !C.isBasal(x) && x.t >= t0 - 45 * MIN && x.t <= t0 + 90 * MIN);
    const nDoses = meal.concat(extra).filter((x) => x.insulin > 0).length;
    const units = meal.concat(extra).reduce((s, x) => s + (x.insulin || 0), 0);
    const e0 = near(t0, 10 * MIN);
    const mg0 = e0 ? e0.mg : meal[0].raw && meal[0].raw.calcGlucose != null ? C.toMg(Number(meal[0].raw.calcGlucose)) : null;
    const box = el('div', 'ft-tl');
    box.setAttribute('aria-label', 'Glucose around this meal');
    const cell = (label, value, cls, sub) => {
      const c = el('div', 'tl-cell' + (cls ? ' ' + cls : ''));
      c.appendChild(el('small', null, label));
      c.appendChild(el('b', null, value));
      c.appendChild(el('i', null, sub || ''));
      box.appendChild(c);
    };
    const L = C.toMg(C.S.low);
    const treating = mg0 != null && mg0 < L;
    cell(treating ? '🍬 Low treat' : '🍽️ Ate', mg0 != null ? C.fmtBG(mg0) + (e0 && C.ARROWS && C.ARROWS[e0.dir] ? ' ' + C.ARROWS[e0.dir] : '') : '–', mg0 != null ? 'bg-' + C.statusOf(mg0) : '', C.clockTime(t0));
    cell('💉 Insulin', units ? r1(units) + ' u' : 'none', units ? 'tl-dose' : 'tl-none', nDoses > 1 ? nDoses + ' doses' : '');
    // a later reading can look "fine" only because you went low and ate: flag those
    // (a low treatment itself starts low: only count a new low after it has come back up)
    const backUp = treating ? (C.entries.filter((e) => e.t > t0 && e.mg >= L).sort((a, b) => a.t - b.t)[0] || { t: Infinity }).t : t0;
    const firstLow = C.entries.filter((e) => e.t > backUp && e.t > t0 + 20 * MIN && e.t <= t0 + 4 * HOUR && e.mg < L).sort((a, b) => a.t - b.t)[0];
    const moreCarbs = trs.filter((x) => !meal.includes(x) && x.carbs > 0 && x.t > t0 + 15 * MIN && x.t <= t0 + 4 * HOUR).sort((a, b) => a.t - b.t);
    let flagged = false;
    for (const h of [1, 2, 4]) {
      const at = t0 + h * HOUR;
      if (at > Date.now() + 2 * MIN) { cell(h + ' h', '…', 'tl-wait', C.clockTime(at)); continue; }
      const e = near(at, 10 * MIN);
      if (!e) { cell(h + ' h', '–', 'tl-none', 'no reading'); continue; }
      const d = mg0 != null ? e.mg - mg0 : null;
      const lowB = firstLow && firstLow.t < at - 5 * MIN, carbB = moreCarbs.find((x) => x.t < at);
      const flag = lowB ? '⬇️ after low' : carbB ? '🍬 +' + Math.round(carbB.carbs) + ' g' : '';
      if (flag) flagged = true;
      cell(h + ' h', C.fmtBG(e.mg) + (flag ? '*' : ''), 'bg-' + C.statusOf(e.mg) + (flag ? ' tl-flag' : ''), flag || (d == null ? '' : Math.abs(d) < 3 ? '±0' : (d > 0 ? '+' : '−') + C.fmtBG(Math.abs(d))));
    }
    const wrap = el('div', 'ft-tl-wrap');
    wrap.appendChild(box);
    const note = [];
    if (firstLow) note.push(`⬇️ Went low at ${C.clockTime(firstLow.t)} (${C.fmtBG(firstLow.mg)})`);
    if (moreCarbs.length) note.push(`🍬 ${moreCarbs.map((x) => Math.round(x.carbs) + ' g at ' + C.clockTime(x.t)).join(', ')} eaten after`);
    if (flagged) note.push('* readings after that aren’t just this meal');
    const foot = el('button', 'tl-foot', (note.length ? note.join(' · ') + ' · ' : '') + '📈 Show the 4 hours');
    foot.type = 'button';
    let chartBox = null;
    foot.addEventListener('click', (e) => {
      e.stopPropagation();
      if (chartBox) { chartBox.remove(); chartBox = null; foot.lastChild.textContent = foot.lastChild.textContent.replace('Hide', 'Show'); return; }
      chartBox = el('div', 'tl-chart');
      if (window.CGMHubMini) chartBox.appendChild(window.CGMHubMini.chart(C.entries, trs, t0 - 30 * MIN, t0 + 4.5 * HOUR, { mark: t0 }));
      wrap.appendChild(chartBox);
      foot.lastChild.textContent = foot.lastChild.textContent.replace('Show', 'Hide');
    });
    wrap.appendChild(foot);
    return wrap;
  }

  function renderWins (trs, wins) {
    const box = $('ft-wins'); box.textContent = '';
    const waterLogs = trs.filter((t) => t.eventType === 'Water').sort((a, b) => a.t - b.t);
    const ml = waterLogs.reduce((s, t) => s + (t.water || 0), 0);
    const goalMl = Number(C.S.waterGoal) || 2000;
    const glasses = Math.round(goalMl / 250), full = Math.floor(ml / 250);
    const w = el('div', 'ft-win');
    const wh = el('div', 'ft-win-head'); wh.appendChild(el('b', null, '💧 Water')); wh.appendChild(el('span', 'muted', (ml / 1000).toFixed(ml % 1000 ? 2 : 0).replace(/0$/, '') + ' / ' + goalMl / 1000 + ' L'));
    w.appendChild(wh);
    const gl = el('div', 'ft-glasses');
    for (let i = 0; i < Math.max(glasses, full + 1); i++) {
      const filled = i < full;
      const b = el('button', 'ft-glass' + (filled ? ' on' : '') + (i === full ? ' next' : ''), filled ? '💧' : i === full ? '+' : ''); b.type = 'button';
      b.setAttribute('aria-label', filled ? 'Remove a glass of water' : 'Add a glass of water (250 ml)');
      b.addEventListener('click', () => (filled && i === full - 1 ? removeLast(b, waterLogs) : !filled ? addWater(b) : toast('Tap the last glass to undo')));
      gl.appendChild(b);
    }
    w.appendChild(gl);
    if (full >= glasses) w.appendChild(cheer('You rock!', 'Goal reached. Drink more if you’re thirsty or exercising, and highs make you thirstier too.'));
    box.appendChild(w);

    for (const k of Object.keys(WINS)) {
      const [ic, label] = WINS[k];
      const goal = Number(C.S[k + 'Goal']) || 3;
      const n = wins[k].length;
      const card = el('div', 'ft-win');
      const h = el('div', 'ft-win-head'); h.appendChild(el('b', null, label)); h.appendChild(el('span', 'muted', n + ' / ' + goal)); card.appendChild(h);
      const row = el('div', 'ft-glasses');
      for (let i = 0; i < Math.max(goal, n); i++) {
        const on = i < n;
        const b = el('button', 'ft-count' + (on ? ' on' : ''), ic); b.type = 'button';
        b.setAttribute('aria-label', on ? 'Remove a ' + label.toLowerCase() + ' serving' : 'Add a ' + label.toLowerCase() + ' serving');
        b.addEventListener('click', () => (on && i === n - 1 ? removeWin(b, wins[k]) : !on ? addWin(b, k) : toast('Tap the last one to undo')));
        row.appendChild(b);
      }
      card.appendChild(row);
      if (n >= goal) card.appendChild(cheer('Score!', 'A round of applause for you. Fibre from ' + label.toLowerCase() + ' helps smooth out rises too.'));
      box.appendChild(card);
    }
  }
  function cheer (title, text) { const d = el('div', 'ft-cheer'); d.appendChild(el('span', 'ft-cheer-ic', '🏆')); const t = el('div'); t.appendChild(el('b', null, title)); t.appendChild(el('div', 'muted small', text)); d.appendChild(t); return d; }
  const whenFor = () => (day === dayStart(Date.now()) ? new Date() : new Date(day + 12 * HOUR));
  function toast (text, bad) {
    const box = $('toasts'); if (!box) return;
    const t = el('div', 'toast' + (bad ? ' bad' : ''), text); box.appendChild(t);
    setTimeout(() => t.classList.add('out'), bad ? 5000 : 1800); setTimeout(() => t.remove(), bad ? 5500 : 2300);
  }
  let saving = false;
  async function act (btn, fn, ok) {
    if (saving) return;
    saving = true;
    // show it straight away; the real numbers come back from Nightscout a moment later
    if (btn) { btn.classList.toggle('on'); btn.classList.add('saving'); }
    document.querySelectorAll('#ft-wins button').forEach((b) => { b.disabled = true; });
    try {
      await fn();
      toast(ok);
      C.hooks.logSaved.forEach((f) => { try { f(); } catch (e) { /* ignore */ } });
    } catch (e) {
      toast('Couldn’t save: ' + (e.message || e), true);
    } finally {
      saving = false;
      await render();
    }
  }
  const addWater = (b) => act(b, () => C.apiPostTreatment({ eventType: 'Water', water: 250, notes: 'Water 250 ml', created_at: whenFor().toISOString(), enteredBy: 'CGM Hub' }), '💧 +250 ml');
  const addWin = (b, k) => act(b, () => C.apiPostTreatment({ eventType: 'Daily Win', win: k, notes: WINS[k][2], created_at: whenFor().toISOString(), enteredBy: 'CGM Hub' }), WINS[k][0] + ' +1 ' + WINS[k][1].toLowerCase());
  const removeLast = (b, logs) => act(b, () => C.apiDeleteTreatment(logs[logs.length - 1]._id), '↩️ Removed');
  const removeWin = (b, docs) => act(b, () => C.apiDeleteTreatment(docs.sort((a, c) => Date.parse(a.created_at) - Date.parse(c.created_at))[docs.length - 1]._id), '↩️ Removed');

  // ---------- press and hold a meal: move it to Breakfast / Lunch / Dinner / Snack ----------
  function holdToMove (node, t) {
    let timer = null, sx = 0, sy = 0, fired = false;
    const cancel = () => { clearTimeout(timer); timer = null; node.classList.remove('holding'); };
    node.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      fired = false; sx = e.clientX; sy = e.clientY;
      node.classList.add('holding');
      timer = setTimeout(() => { fired = true; node.classList.remove('holding'); try { if (navigator.vibrate) navigator.vibrate(20); } catch (x) { /* ignore */ } moveMenu(t); }, 500);
    });
    node.addEventListener('pointermove', (e) => { if (timer && (Math.abs(e.clientX - sx) > 10 || Math.abs(e.clientY - sy) > 10)) cancel(); });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => node.addEventListener(ev, cancel));
    node.addEventListener('contextmenu', (e) => e.preventDefault());
    // a long press must not also open the editor
    node.addEventListener('click', (e) => { if (fired) { e.stopImmediatePropagation(); e.preventDefault(); fired = false; } }, true);
  }
  let menu = null;
  function moveMenu (t) {
    if (!menu) {
      menu = el('div', 'modal sheet-modal'); menu.hidden = true; menu.setAttribute('role', 'dialog'); menu.setAttribute('aria-modal', 'true');
      menu.addEventListener('click', (e) => { if (e.target === menu) menu.hidden = true; });
      document.body.appendChild(menu);
    }
    menu.textContent = '';
    const card = el('div', 'modal-card sheet-card move-card');
    const head = el('div', 'sheet-head'); head.appendChild(el('h2', null, 'Move to…'));
    const x = el('button', 'link', 'Cancel'); x.type = 'button'; x.addEventListener('click', () => { menu.hidden = true; }); head.appendChild(x);
    card.appendChild(head);
    card.appendChild(el('p', 'muted small', (t.notes || 'This meal') + ' · ' + C.clockTime(t.t)));
    const cur = (t.raw && t.raw.mealGroup) || autoGroup(t.t);
    const grid = el('div', 'move-grid');
    for (const [name, icon] of MEALS) {
      const b = el('button', 'btn' + (name === cur ? ' primary' : ''), icon + ' ' + name); b.type = 'button';
      b.addEventListener('click', async () => {
        menu.hidden = true;
        if (name === cur) return;
        try {
          await C.apiPutTreatment(Object.assign({}, t.raw, { mealGroup: name, mealGroupMoved: true }));
          toast('Moved to ' + name);
          if (C.refresh) await C.refresh(false);
          render();
        } catch (e) { toast(/40[13]/.test(e.message) ? 'Your Nightscout token can’t edit logs.' : 'Couldn’t move it: ' + e.message, true); }
      });
      grid.appendChild(b);
    }
    card.appendChild(grid);
    const ed = el('button', 'btn ghost', '✏️ Edit or delete instead'); ed.type = 'button';
    ed.addEventListener('click', () => { menu.hidden = true; if (window.CGMHubEdit) window.CGMHubEdit.open(t); });
    card.appendChild(ed);
    menu.appendChild(card);
    menu.hidden = false;
  }

  // ---------- + on a meal: the Food sheet, with that meal picked ----------
  function openFood (name) {
    C.go('log');
    if (window.CGMHubLogHub) window.CGMHubLogHub.openSheet('food');
    const F = window.CGMHubFeatures;
    if (day !== dayStart(Date.now())) {
      const h = (MEALS.find((m) => m[0] === name) || [])[3] || 12;
      $('log-time').value = C.toLocalInput(new Date(day + h * HOUR));
    }
    if (F && F.setMealGroup) F.setMealGroup(name);
  }

  $('ft-prev').addEventListener('click', () => { day -= DAY; render(); });
  $('ft-next').addEventListener('click', () => { if (day < dayStart(Date.now())) { day += DAY; render(); } });
  $('ft-goals').addEventListener('click', () => { if (window.CGMHubSettings) window.CGMHubSettings.open('nutrition', 'nut-settings'); else C.go('settings'); });
  C.hooks.view.push((v) => { if (v === 'food') { if (day > dayStart(Date.now())) day = dayStart(Date.now()); render(); } });
  C.hooks.logSaved.push(() => { if (!$('view-food').hidden) render(); });
  let lastAuto = 0;
  C.hooks.render.push(() => { if (!$('view-food').hidden && Date.now() - lastAuto > 2 * MIN) { lastAuto = Date.now(); render(); } });

  window.CGMHubFoodTab = { render, goals };
})();
