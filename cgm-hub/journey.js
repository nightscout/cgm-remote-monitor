/* CGM Hub: 🗺️ Diabetes Mastery Journey (Pet tab).
 * 5 chapters tied to real skills, a cozy camp trail, buddy evolution (Kid → Scout → Explorer → Ranger → Master),
 * 7-day ⚔️ boss quests suggested from your own meal data with a before/after scoreboard,
 * 🔬 Scientist XP for noticing *why* (tagging spikes/dips, 3-hour post-meal checks),
 * pattern-mastery badges and a 🩺 care team prep summary.
 * Rewards curiosity and consistency, never "perfect numbers". Nothing here can cost you XP. */
(function () {
  'use strict';
  const C = window.CGMHubCore, Gm = window.CGMHubGame;
  if (!C || !Gm) return;
  const { $, el, MIN, HOUR, DAY } = C;
  const KEY = 'cgmhub.journey.v1';
  const MGL = 18;

  // ---------- state ----------
  let J = null;
  try { J = JSON.parse(localStorage.getItem(KEY)); } catch (e) { J = null; }
  J = Object.assign({ done: {}, awards: [], tags: [], meals: {}, nights: {}, basal: {}, late: {}, pre: {}, lowWin: null, checks: {}, prep: null, visit: '', item: null }, J || {});
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(J)); } catch (e) { /* ignore */ } };
  // keep the maps small (4 months)
  { const cut = Date.now() - 120 * DAY; for (const m of [J.meals, J.late, J.pre]) for (const k of Object.keys(m)) if ((m[k] && m[k].t ? m[k].t : Number(k) * MIN) < cut) delete m[k]; }

  const { dayKey, keyToTime, todayKey } = Gm;
  const median = (a) => { const s = a.filter((x) => x != null && isFinite(x)).sort((x, y) => x - y); if (!s.length) return null; const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const mmol = () => C.S.units === 'mmol';
  const fmtD = (mg) => (mg >= 0 ? '+' : '−') + (mmol() ? (Math.abs(mg) / MGL).toFixed(1) : Math.round(Math.abs(mg)));
  const pct = (x) => Math.round(x * 100) + '%';
  const cap1 = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const plural = (slot) => slot + (slot === 'lunch' ? 'es' : 's');
  const aStage = (st) => (/^[AEIOU]/.test(st) ? 'an ' : 'a ') + st;
  const petName = () => { const g = Gm.G; return g.pet ? g.pet.name : 'Your buddy'; };
  const petEmoji = () => { const g = Gm.G; return g.pet ? g.pet.emoji : '🥚'; };

  // ---------- awards (XP lands on the day it was earned; game.js adds them to that day's score) ----------
  const SCI_CAP = 100;
  function award (a) {
    if (J.awards.some((x) => x.id === a.id)) return 0;
    const k = todayKey();
    let xp = a.xp;
    if (a.sci) { const used = J.awards.filter((x) => x.k === k && x.sci).reduce((s, x) => s + x.xp, 0); xp = Math.max(0, Math.min(xp, SCI_CAP - used)); }
    J.awards.push(Object.assign({}, a, { xp, k }));
    save();
    Gm.render();
    return xp;
  }
  const awardsFor = (k) => J.awards.filter((a) => a.k === k && a.xp > 0);

  // ---------- data: learn from the last 3 weeks, remember what was seen (so progress survives the window moving) ----------
  let busy = false, lastAt = 0;
  async function refresh (force) {
    const I = window.CGMHubInsights, X = window.CGMHubExplore;
    if (busy || !I || !X || (!C.entries.length && !C.S.demo)) return;
    if (!force && Date.now() - lastAt < 10 * MIN) return;
    busy = true;
    try {
      const b = Date.now(), a = b - 21 * DAY;
      const d = await I.loadData(a, b);
      ingest(X.events(d.series, d.trs), d.series, d.trs);
      lastAt = Date.now();
      const changed = checkChapters();
      save();
      if (changed || force) Gm.render();
    } catch (e) { console.error(e); } finally { busy = false; }
  }
  const peak1Of = (series, e) => { const w = series.filter((p) => p.t >= e.t && p.t <= e.t + 90 * MIN); return w.length >= 6 ? Math.max(...w.map((p) => p.mg)) - e.pre : null; };
  function ingest (events, series, trs) {
    const L = C.toMg(C.S.low), H = C.toMg(C.S.high);
    for (const e of events) {
      const id = String(Math.round(e.t / MIN));
      if (e.kind === 'meal' || e.kind === 'mealcorr' || e.kind === 'food') {
        J.meals[id] = { t: e.t, slot: e.slot, pre: e.pre, peak1: peak1Of(series, e), low: !!(e.lowIn || e.cutTreat || e.nadir < 72) };
      }
      if (e.kind === 'corr') {
        const h = new Date(e.t).getHours();
        if (h >= 21 || h < 3) {
          const w = series.filter((p) => p.t > e.t && p.t <= e.t + 6 * HOUR);
          if (w.length >= 40) { const last = w[w.length - 1].mg; J.late[id] = { t: e.t, ok: !w.some((p) => p.mg < 72) && last >= 81 && last <= 162 }; }
        }
      }
    }
    // nights 00:00–06:00 fully in range; clean basal nights (Basal check rules)
    const B = window.CGMHubBasal;
    for (let i = 1; i <= 21; i++) {
      const k = dayKey(Date.now() - i * DAY + 2 * HOUR), d0 = keyToTime(k);
      const pts = series.filter((p) => p.t >= d0 && p.t < d0 + 6 * HOUR);
      if (pts.length >= 50) J.nights[k] = pts.every((p) => p.mg >= L && p.mg <= H);
      if (B && B.checkNight) { try { const r = B.checkNight(d0, series, trs); if (r && r.state && r.state !== 'skip' && r.state !== 'future') J.basal[k] = { state: r.state, drift: r.drift }; } catch (e) { /* skip */ } }
    }
    // pre-boluses: insulin 10+ min before eating
    const carbs = trs.filter((t) => t.carbs >= 10 && !(t.raw && t.raw.lowTreat));
    for (const t of carbs) {
      const pre = Number(t.raw && t.raw.preBolusMin) || 0;
      const early = trs.find((b) => b.insulin > 0 && !C.isBasal(b) && !(b.carbs > 0) && t.t - b.t >= 10 * MIN && t.t - b.t <= 45 * MIN);
      if (pre >= 10 || early) J.pre[String(Math.round(t.t / MIN))] = { t: t.t };
    }
    // riskiest low window (last 14 days)
    const V = window.CGMHubVerdicts;
    const recent = series.filter((p) => p.t >= Date.now() - 14 * DAY);
    if (V && recent.length > 288 * 5) {
      const by = {}; let n = 0, inLow = false;
      for (const p of recent) { if (p.mg < 72 && !inLow) { n++; const b = V.blockOf(p.t); by[b] = (by[b] || 0) + 1; } inLow = p.mg < 72; }
      const top = Object.entries(by).sort((x, y) => y[1] - x[1])[0];
      const label = top ? (V.BLOCKS.find((b) => b[0] === top[0]) || [])[1] : null;
      J.lowWin = top ? { block: top[0], label, n: top[1], total: n } : { none: true, total: 0 };
    }
  }

  // ---------- chapters ----------
  const STAGES = ['Kid', 'Scout', 'Explorer', 'Ranger', 'Master'];
  const periodsN = () => (C.periods || []).filter((p) => p.kind === 'period-start').length;
  const orderN = () => {
    const g = Gm.G; let n = 0;
    for (const q of Object.values(g.quests || {})) if ((q.done || []).includes('veggies')) n++;
    return n + J.tags.filter((t) => t.tag === 'veggies').length;
  };
  const bestRun = (map) => { let best = 0, run = 0, prev = null; for (const k of Object.keys(map).sort()) { const cont = prev && keyToTime(k) - keyToTime(prev) <= 1.2 * DAY; run = map[k] ? (cont ? run + 1 : 1) : 0; if (!map[k]) run = 0; best = Math.max(best, run); prev = k; } return best; };
  function experiments () {
    const seen = new Set(), out = [];
    for (const e of [Gm.experiment].concat(Gm.past)) { if (!e) continue; const id = e.id + '|' + e.start; if (seen.has(id)) continue; seen.add(id); out.push(e); }
    return out;
  }
  const bossWins = (test) => experiments().filter((e) => e.boss && e.finished && e.success && test(e)).length;
  const CH = [
    { icon: '🌿', place: 'Mossy Clearing', title: 'Data & Basal Baseline', item: ['⛺', 'Cozy tent'],
      blurb: 'Every map starts with knowing where you stand. Clean basal nights + meals with a starting number = a baseline you can trust.',
      steps: [
        ['basal', '🌙', 'Log 5 clean basal nights', 5, () => Object.keys(J.basal).length, 'No food or rapid insulin for ~4 h before your night window (🌙 Basal check on Trends).'],
        ['premeal', '🍽️', 'Log 10 meals with a pre-meal CGM reading', 10, () => Object.keys(J.meals).length, 'Any meal logged while your CGM is reading counts.'],
      ] },
    { icon: '🌲', place: 'Whispering Pines', title: 'Taming the Lows', item: ['🔥', 'Campfire'],
      blurb: 'Find when lows like to sneak up on you, then run one small 7-day experiment to push post-meal lows under 20%.',
      steps: [
        ['lowwin', '🔎', 'Find your riskiest low window', 1, () => (J.lowWin ? 1 : 0), () => (J.lowWin ? (J.lowWin.none ? 'No lows in the last 2 weeks 🎉' : 'Yours: ' + J.lowWin.label + ' (' + J.lowWin.n + ' of ' + J.lowWin.total + ' lows in 2 weeks)') : 'Works itself out from 5+ days of CGM data.')],
        ['lowboss', '⚔️', 'Beat a 7-day boss quest with post-meal lows under 20%', 1, () => bossWins((e) => e.score && e.score.exp && e.score.exp.n >= 3 && e.score.exp.lowRate < 0.2), 'Pick one from ⚔️ Boss quests below.'],
      ] },
    { icon: '✨', place: 'Starlight Ridge', title: 'Smoothing the Peaks', item: ['🔭', 'Star telescope'],
      blurb: 'Timing beats willpower: a little pre-bolus lead time and eating veggies or protein first flatten the curve.',
      steps: [
        ['pre', '⏱️', 'Pre-bolus 5 meals (insulin 10+ min before eating)', 5, () => Object.keys(J.pre).length, 'Use “eat in 10/15 min” when you log, or log the insulin first.'],
        ['order', '🥦', 'Veggies or protein first at 5 meals', 5, orderN, 'The 🥦 quest or the 🥦 tag in the 🔬 lab both count.'],
      ] },
    { icon: '🗼', place: 'Lookout Tower', title: 'Overnight Stability', item: ['🏮', 'Lantern'],
      blurb: 'Calm nights make calm mornings. Learn how late corrections really land, then string together in-range nights.',
      steps: [
        ['late', '🌙', '3 late corrections that land softly (4.5–9.0, no low)', 3, () => Object.values(J.late).filter((x) => x.ok).length, 'A correction between 9 PM and 3 AM, checked 6 h later.'],
        ['nights', '😴', '3 in-range nights in a row (midnight–6 AM)', 3, () => bestRun(J.nights), 'Works itself out from your CGM.'],
      ] },
    { icon: '🏔️', place: 'Summit Camp', title: 'Cycle & Stress Sync', item: ['🚩', 'Summit flag'],
      blurb: 'Hormones and stress shift insulin sensitivity. Track a full cycle and tag what you notice so you (and your care team) can see the pattern.',
      steps: [
        ['cycle', '🩸', 'Log a full cycle (2 period starts)', 2, periodsN, 'Log → 🩸 Period.'],
        ['ctx', '🌸', 'Tag 4 luteal, follicular or stress moments', 4, () => J.tags.filter((t) => ['luteal', 'follicular', 'stress'].includes(t.tag)).length, 'Tag a spike or dip in the 🔬 lab below.'],
      ] },
  ];
  const doneN = () => { let n = 0; while (n < CH.length && J.done[n]) n++; return n; };
  const stage = () => STAGES[Math.min(doneN(), STAGES.length - 1)];
  function stepState (st) { const [id, icon, text, goal, fn, hint] = st; let v = 0; try { v = fn(); } catch (e) { v = 0; } return { id, icon, text, goal, v: Math.min(v, goal), done: v >= goal, hint: typeof hint === 'function' ? hint() : hint }; }
  function checkChapters () {
    let changed = false;
    for (let n = 0; n < CH.length; n++) {
      if (J.done[n]) continue;
      if (!CH[n].steps.map(stepState).every((s) => s.done)) break; // chapters go in order
      J.done[n] = todayKey();
      award({ id: 'ch' + n, label: 'Chapter ' + (n + 1) + ' complete: ' + CH[n].title, xp: 200, icon: '🗺️' });
      const next = CH[n + 1];
      setTimeout(() => { Gm.confetti(); Gm.toast('🗺️ Chapter ' + (n + 1) + ' done! ' + petName() + ' is now ' + aStage(STAGES[Math.min(n + 1, 4)]) + (next ? ' · ' + next.icon + ' ' + next.place + ' unlocked' : ' · 🏔️ Summit reached!')); }, 300);
      changed = true;
    }
    return changed;
  }

  // ---------- camp map ----------
  const NODES = [[38, 176], [112, 146], [196, 162], [252, 96], [300, 42]];
  function mapSvg () {
    const n = doneN();
    const path = 'M38 176 C70 178 86 148 112 146 S168 170 196 162 S236 124 252 96 S280 52 300 42';
    let s = '<svg viewBox="0 0 340 214" class="camp-map" role="img" aria-label="Journey trail: ' + n + ' of 5 chapters done">' +
      '<defs><linearGradient id="cmSky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#28335c"/><stop offset=".55" stop-color="#5b6aa6"/><stop offset="1" stop-color="#9bc79a"/></linearGradient></defs>' +
      '<rect width="340" height="214" rx="16" fill="url(#cmSky)"/>' +
      '<g fill="#fff" opacity=".8"><circle cx="40" cy="30" r="1.4"/><circle cx="92" cy="18" r="1"/><circle cx="150" cy="40" r="1.3"/><circle cx="214" cy="22" r="1"/><circle cx="324" cy="78" r="1.2"/><circle cx="20" cy="88" r="1"/><circle cx="180" cy="72" r="1"/></g>' +
      '<circle cx="62" cy="50" r="10" fill="#fff6c9" opacity=".9"/>' +
      '<path d="M160 214 L260 70 L300 30 L340 90 L340 214 Z" fill="#4a5a88" opacity=".85"/><path d="M286 46 L300 30 L314 50 L306 46 L300 52 L292 46 Z" fill="#fff" opacity=".9"/>' +
      '<path d="M0 214 L0 150 Q60 128 120 150 T240 160 T340 150 L340 214 Z" fill="#6aa86c"/>' +
      '<path d="M0 214 L0 180 Q80 166 170 186 T340 182 L340 214 Z" fill="#4f8f55"/>' +
      [[20, 140], [150, 134], [168, 140], [226, 128], [86, 168]].map(([x, y]) => `<path d="M${x} ${y} l7 16 h-14 z M${x} ${y + 8} l9 18 h-18 z" fill="#2f6b3d"/>`).join('') +
      `<path d="${path}" stroke="#f3e2b8" stroke-width="6" fill="none" stroke-linecap="round" stroke-dasharray="1 10" opacity=".95"/>`;
    NODES.forEach(([x, y], i) => {
      const done = i < n, cur = i === n, locked = i > n;
      s += `<g class="cm-node${cur ? ' cur' : ''}"><circle cx="${x}" cy="${y}" r="${cur ? 17 : 14}" fill="${done ? '#7cc47f' : cur ? '#ffd166' : '#8b93a8'}" stroke="#fff" stroke-width="2.5"/>` +
        `<text x="${x}" y="${y + 5}" text-anchor="middle" font-size="${cur ? 15 : 13}">${locked ? '🔒' : CH[i].icon}</text>` +
        `<text x="${x}" y="${y + (i === 4 ? -22 : 28)}" text-anchor="middle" font-size="9" font-weight="700" fill="#fff" stroke="rgba(0,0,0,.45)" stroke-width="2.4" paint-order="stroke" font-family="system-ui,sans-serif">${CH[i].place}</text></g>`;
      if (done) s += `<text x="${x + 16}" y="${y - 8}" font-size="13">${CH[i].item[0]}</text>`;
    });
    const at = NODES[Math.min(n, 4)];
    s += `<text class="cm-pet" x="${at[0] - (n >= 5 ? 0 : 26)}" y="${at[1] - (n >= 5 ? 24 : 12)}" text-anchor="middle" font-size="20">${petEmoji()}</text></svg>`;
    return s;
  }
  function renderJourney () {
    const card = $('journey-card'); if (!card) return;
    card.textContent = '';
    const n = doneN();
    const head = el('div', 'card-head'); head.appendChild(el('h2', null, '🗺️ Mastery Journey')); head.appendChild(el('span', 'muted small', n + ' / 5 chapters'));
    card.appendChild(head);
    const map = el('div', 'camp-wrap'); map.innerHTML = mapSvg(); card.appendChild(map);
    if (n >= CH.length) {
      card.appendChild(el('p', 'b', '🏔️ Summit Camp: ' + petName() + ' the Master. You did all five chapters! 🎉'));
      card.appendChild(el('p', 'muted small', 'Keep running ⚔️ boss quests and tagging in the 🔬 lab: the badges keep coming.'));
    } else {
      const ch = CH[n];
      card.appendChild(el('div', 'jr-where', '📍 ' + ch.place + ' · ' + petName() + ' the ' + stage()));
      card.appendChild(el('h3', 'jr-title', 'Chapter ' + (n + 1) + ': ' + ch.title));
      card.appendChild(el('p', 'muted small', ch.blurb));
      for (const st of ch.steps.map(stepState)) {
        const row = el('div', 'quest' + (st.done ? ' done' : ''));
        row.appendChild(el('span', 'q-ic', st.done ? '✅' : st.icon));
        const mid = el('div', 'grow');
        mid.appendChild(el('div', 'q-text', st.text));
        const b = el('div', 'bar q'); const f = el('span'); f.style.width = (st.v / st.goal) * 100 + '%'; b.appendChild(f); mid.appendChild(b);
        mid.appendChild(el('div', 'muted small', (st.goal > 1 ? st.v + ' / ' + st.goal + ' · ' : '') + (st.hint || '')));
        row.appendChild(mid); card.appendChild(row);
      }
      card.appendChild(el('p', 'jr-reward small', '🎁 Finish it: +200 XP · ' + ch.item[0] + ' ' + ch.item[1] + ' for camp · ' + petName() + ' becomes ' + aStage(STAGES[Math.min(n + 1, 4)]) + (CH[n + 1] ? ' · unlocks ' + CH[n + 1].icon + ' ' + CH[n + 1].place : '')));
    }
    const all = el('details', 'jr-all'); all.appendChild(el('summary', null, 'All chapters'));
    CH.forEach((ch, i) => { const li = el('div', 'jr-row' + (i < n ? ' done' : i > n ? ' locked' : '')); li.appendChild(el('span', null, (i < n ? '✅' : i > n ? '🔒' : '📍') + ' ' + (i + 1) + '. ' + ch.title)); li.appendChild(el('small', 'muted', ch.icon + ' ' + ch.place + (J.done[i] ? ' · ' + new Date(keyToTime(J.done[i])).toLocaleDateString([], { month: 'short', day: 'numeric' }) : ''))); all.appendChild(li); });
    card.appendChild(all);
  }
  // 🏕️ camp items (next to the wardrobe) + the chosen one beside your buddy
  function renderCamp () {
    const box = $('camp-items'); if (!box) return;
    box.textContent = '';
    CH.forEach((ch, i) => {
      const ok = !!J.done[i];
      const b = el('button', 'wear' + (ok && J.item === ch.item[0] ? ' on' : '') + (ok ? '' : ' locked')); b.type = 'button'; b.disabled = !ok;
      b.appendChild(el('span', 'w-ic', ok ? ch.item[0] : '🔒'));
      b.appendChild(el('small', null, ok ? ch.item[1] : ch.item[1] + ' · Ch ' + (i + 1)));
      b.addEventListener('click', () => { J.item = J.item === ch.item[0] ? null : ch.item[0]; save(); Gm.render(); });
      box.appendChild(b);
    });
    const stg = document.querySelector('#game-pet .pet-stage');
    if (stg && J.item && !stg.querySelector('.camp-deco')) stg.appendChild(el('span', 'camp-deco', J.item));
  }

  // ---------- ⚔️ boss quests ----------
  function slotStats (slot, a, b) {
    const ms = Object.values(J.meals).filter((m) => m.t >= a && m.t < b && m.slot === slot);
    return { n: ms.length, lowRate: ms.length ? ms.filter((m) => m.low).length / ms.length : 0, peak: median(ms.map((m) => m.peak1)) };
  }
  // the full menu for one meal (used for "All boss quests")
  function allBosses (slot) {
    const Name = cap1(slot);
    return [
      { id: 'boss:prebolus:' + slot, icon: '⏱️', title: '15-min ' + Name + ' Pre-Bolus', boss: { type: 'peaks', slot }, experiment: 'For 7 days, take your ' + slot + ' insulin 15 minutes before you start eating. Have fast sugar handy in case you dip.' },
      { id: 'boss:order:' + slot, icon: '🥦', title: 'Veggies & Protein First at ' + Name, boss: { type: 'peaks', slot }, experiment: 'For 7 days, eat the veggie or protein part of ' + slot + ' first and the carbs last.' },
      { id: 'boss:firstbite:' + slot, icon: '🍽️', title: 'Dose at First Bite for ' + Name, boss: { type: 'lows', slot }, experiment: 'For 7 days, take your ' + slot + ' insulin as you take the first bite (not before). Keep fast sugar handy.' },
      { id: 'boss:walk:' + slot, icon: '🚶', title: '10-min Walk After ' + Name, boss: { type: 'peaks', slot }, experiment: 'For 7 days, take a 10-minute walk within 30 minutes of finishing ' + slot + '.' },
    ];
  }
  function suggestions () {
    const now = Date.now(), out = [];
    for (const slot of ['breakfast', 'lunch', 'dinner']) {
      const st = slotStats(slot, now - 14 * DAY, now + 1);
      if (st.n < 3) continue;
      const Name = cap1(slot);
      if (st.lowRate >= 0.25) {
        out.push({ rank: 2 + st.lowRate, id: 'boss:firstbite:' + slot, icon: '🍽️', title: 'Dose at First Bite for ' + Name, boss: { type: 'lows', slot },
          why: Math.round(st.lowRate * st.n) + ' of ' + st.n + ' ' + plural(slot) + ' went low in 2 weeks', experiment: 'For 7 days, take your ' + slot + ' insulin as you take the first bite (not before). Keep everything else the same, and keep fast sugar handy.' });
      } else if (st.peak != null && st.peak > 54) {
        out.push({ rank: 1 + st.peak / 100, id: 'boss:prebolus:' + slot, icon: '⏱️', title: '15-min ' + Name + ' Pre-Bolus', boss: { type: 'peaks', slot },
          why: Name + ' 1 h peak is typically ' + fmtD(st.peak) + ' (' + st.n + ' meals)', experiment: 'For 7 days, take your ' + slot + ' insulin 15 minutes before you start eating (“eat in 15 min” when you log sets a timer). Have fast sugar handy in case you dip.' });
      }
      if (st.peak != null && st.peak > 36 && st.lowRate < 0.25) {
        out.push({ rank: 0.5 + st.peak / 200, id: 'boss:order:' + slot, icon: '🥦', title: 'Veggies & Protein First at ' + Name, boss: { type: 'peaks', slot },
          why: Name + ' rises ' + fmtD(st.peak) + ' in the first hour', experiment: 'For 7 days, eat the veggie or protein part of ' + slot + ' first and the carbs last. Same food, new order.' });
      }
    }
    return out.sort((x, y) => y.rank - x.rank).slice(0, 3);
  }
  function renderBossPicker () {
    const card = $('boss-card'); if (!card) return;
    const ex = Gm.experiment;
    const running = !!(ex && !ex.finished);
    card.hidden = false;
    card.textContent = '';
    const head = el('div', 'card-head'); head.appendChild(el('h2', null, '⚔️ Boss quests for you')); head.appendChild(el('span', 'muted small', '7 days · +250 XP'));
    card.appendChild(head);
    if (running) card.appendChild(el('p', 'q-why', '🧪 You’re running “' + ex.title + '”. Starting one of these swaps it (XP you earned stays).'));
    const sug = suggestions();
    const row = (s, why) => {
      const r = el('div', 'quest boss-sug');
      r.appendChild(el('span', 'q-ic', s.icon));
      const mid = el('div', 'grow'); mid.appendChild(el('div', 'q-text', s.title)); if (why && s.why) mid.appendChild(el('div', 'q-why', '📊 ' + s.why)); mid.appendChild(el('div', 'muted small', s.experiment));
      r.appendChild(mid);
      const on = !!(ex && ex.id === s.id && !ex.finished);
      const b = el('button', 'btn slim' + (on ? '' : ' primary'), on ? 'Running' : running ? 'Swap' : 'Start'); b.type = 'button'; b.disabled = on;
      b.addEventListener('click', () => { if (Gm.startExperiment(s)) scoreBoss(Gm.experiment, false); });
      r.appendChild(b);
      return r;
    };
    if (sug.length) {
      card.appendChild(el('p', 'muted small', 'Picked from your last 2 weeks of meals. You’ll get a before vs after scoreboard: your baseline week against your experiment week.'));
      for (const s of sug) card.appendChild(row(s, true));
    } else {
      card.appendChild(el('p', 'muted small', Object.keys(J.meals).length < 6 ? 'Log a few more meals with your CGM on (3+ per breakfast, lunch or dinner) and I’ll suggest one from your own numbers. Or pick any below.' : 'Your meals look steady right now: no boss is calling! 🎉 Pick any below if you’re curious.'));
    }
    // every boss quest, any meal: always pickable
    const all = el('details', 'boss-all'); all.open = !sug.length;
    all.appendChild(el('summary', null, '📜 All boss quests'));
    const seg = el('div', 'seg boss-slots'); let pickSlot = 'lunch';
    const list = el('div');
    const fill = () => { list.textContent = ''; for (const s of allBosses(pickSlot)) if (!sug.some((x) => x.id === s.id)) list.appendChild(row(s, false)); seg.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x.dataset.slot === pickSlot)); };
    for (const sl of ['breakfast', 'lunch', 'dinner']) { const b = el('button', null, cap1(sl)); b.type = 'button'; b.dataset.slot = sl; b.addEventListener('click', () => { pickSlot = sl; fill(); }); seg.appendChild(b); }
    all.appendChild(seg); all.appendChild(list); fill();
    card.appendChild(all);
    card.appendChild(el('p', 'muted small', '⚠️ Small, safe changes only. If anything feels off, stop and check with your care team.'));
  }
  // baseline week (7 days before) vs experiment week, for that meal
  const scoring = new Set();
  async function scoreBoss (ex, final) {
    if (!ex || !ex.boss || scoring.has(ex.id + ex.start)) return;
    if (ex.score && (ex.score.final || (!final && Date.now() - ex.score.at < 30 * MIN))) return;
    const I = window.CGMHubInsights, X = window.CGMHubExplore; if (!I || !X) return;
    scoring.add(ex.id + ex.start);
    try {
      const s0 = keyToTime(ex.start), s1 = Math.min(Date.now(), s0 + 7 * DAY);
      const d = await I.loadData(s0 - 7 * DAY, s1);
      const L = C.toMg(C.S.low), H = C.toMg(C.S.high);
      const ev = X.events(d.series, d.trs).filter((e) => (e.kind === 'meal' || e.kind === 'mealcorr' || e.kind === 'food') && e.slot === ex.boss.slot);
      const m = (a, b) => {
        const es = ev.filter((e) => e.t >= a && e.t < b), ser = d.series.filter((p) => p.t >= a && p.t < b);
        return { n: es.length, peak: median(es.map((e) => peak1Of(d.series, e))), lowRate: es.length ? es.filter((e) => e.lowIn || e.cutTreat || e.nadir < 72).length / es.length : 0, tir: ser.length ? ser.filter((p) => p.mg >= L && p.mg <= H).length / ser.length : null };
      };
      ex.score = { at: Date.now(), base: m(s0 - 7 * DAY, s0), exp: m(s0, s1), final: !!final };
      Gm.save();
      if (final) { checkChapters(); save(); }
      Gm.render();
    } catch (e) { console.error(e); } finally { scoring.delete(ex.id + ex.start); }
  }
  function renderBoss (card, ex) {
    if (!ex.score) { card.appendChild(el('p', 'muted small', 'Working out your baseline week…')); scoreBoss(ex, ex.finished); return; }
    if (!ex.finished) scoreBoss(ex, false);
    const { base, exp } = ex.score;
    const t = el('table', 'boss-tbl');
    const tr = (cells, cls) => { const r = el('tr', cls); cells.forEach((c, i) => r.appendChild(el(i ? 'td' : 'th', null, c))); return r; };
    t.appendChild(tr(['', 'Baseline week', ex.finished ? 'Experiment week' : 'So far']));
    const better = (a, b, lowerBetter) => (a == null || b == null || exp.n < 3 ? '' : (lowerBetter ? b < a - 0.01 : b > a + 0.01) ? ' ✅' : '');
    t.appendChild(tr(['⛰️ Median 1 h peak', base.peak == null ? '–' : fmtD(base.peak), (exp.peak == null ? '–' : fmtD(exp.peak)) + better(base.peak, exp.peak, true)]));
    t.appendChild(tr(['🧃 Post-meal lows', base.n ? pct(base.lowRate) : '–', (exp.n ? pct(exp.lowRate) : '–') + better(base.lowRate, exp.lowRate, true)]));
    t.appendChild(tr(['🎯 Time in range', base.tir == null ? '–' : pct(base.tir), (exp.tir == null ? '–' : pct(exp.tir)) + better(base.tir, exp.tir, false)]));
    t.appendChild(tr(['🍽️ ' + cap1(plural(ex.boss.slot)) + ' counted', String(base.n), String(exp.n)], 'muted'));
    const wrap = el('div', 'ex-tbl-scroll'); wrap.appendChild(t); card.appendChild(wrap);
    if (!ex.finished && exp.n < 3) card.appendChild(el('p', 'muted small', 'Early days: the scoreboard firms up after 3+ ' + plural(ex.boss.slot) + '.'));
    if (ex.finished && exp.n) {
      const wins = [base.peak != null && exp.peak != null && exp.peak < base.peak, exp.lowRate < base.lowRate || (exp.lowRate === 0 && base.lowRate === 0), exp.tir != null && base.tir != null && exp.tir > base.tir].filter(Boolean).length;
      card.appendChild(el('p', 'small', wins >= 2 ? '🎉 Better on ' + wins + ' of 3. Worth keeping, and worth telling your care team.' : 'Mixed results. That’s real data too: one week is short, and now you know more than before.'));
    }
  }

  // ---------- 🔬 scientist lab: the app notes the context by itself, you only add what it cannot know ----------
  // (the engine lives in why.js: cycle phase, meal, bolus timing, insulin, exercise, sleep are filled in automatically)
  const Wh = () => window.CGMHubWhy;
  const labSel = {}, labMore = {}; // chips picked so far / "More" opened, per swing
  function swings () {
    const W = Wh();
    if (!W) return [];
    const pts = C.entries.filter((e) => Date.now() - e.t < 12 * HOUR).slice().sort((a, b) => a.t - b.t);
    return W.detect(pts).reverse();
  }
  async function logSwing (sw, picks, ctx) {
    const W = Wh();
    const tags = picks.length ? picks : ['unknown'];
    // phases were noted automatically: keep them counting for the cycle chapter and badges
    const auto = ((ctx && ctx.flags) || []).filter((k) => ['luteal', 'follicular', 'ovulation', 'menstrual'].includes(k));
    for (const tg of tags.concat(auto)) if (!J.tags.some((x) => x.id === sw.id && x.tag === tg)) J.tags.push({ id: sw.id, t: sw.t, tag: tg, kind: sw.kind, mg: sw.mg, auto: auto.includes(tg) && !tags.includes(tg) });
    save();
    const names = tags.map((k) => W.labelOf(k)[1].toLowerCase()).join(', ');
    const xp = award({ id: 'tag:' + sw.id, label: 'Looked into a ' + sw.kind, xp: 15, icon: '🔬', sci: true });
    Gm.toast('🔬 Noted: ' + names + (xp ? ' · +' + xp + ' Scientist XP' : ''));
    try { await C.apiPostTreatment({ eventType: 'Note', created_at: new Date(sw.start).toISOString(), enteredBy: 'CGM Hub', notes: '🏷️ ' + names + ' (' + sw.kind + ' to ' + C.fmtBG(sw.mg) + ')', ctxTag: tags[0], ctxTags: tags, ctxFlags: (ctx && ctx.flags) || [], ctxFor: sw.kind }); } catch (e) { /* kept locally */ }
    W.bust(); delete labSel[sw.id]; delete labMore[sw.id];
    checkChapters(); save(); Gm.render();
  }
  function nearMg (t) { let best = null; for (const e of C.entries) { const d = Math.abs(e.t - t); if (d <= 10 * MIN && (!best || d < Math.abs(best.t - t))) best = e; } return best; }
  function threeHour () {
    const now = Date.now();
    return C.treatments.filter((t) => t.carbs >= 10 && !(t.raw && t.raw.lowTreat) && now - t.t >= 2.75 * HOUR && now - t.t <= 4 * HOUR && !J.checks[String(Math.round(t.t / MIN))])
      .sort((a, b) => b.t - a.t).slice(0, 1);
  }
  function renderLab () {
    const card = $('lab-card'); if (!card) return;
    card.textContent = '';
    const head = el('div', 'card-head'); head.appendChild(el('h2', null, '🔬 Scientist lab'));
    const today = todayKey(); const sciXp = J.awards.filter((a) => a.k === today && a.sci).reduce((s, a) => s + a.xp, 0);
    head.appendChild(el('span', 'muted small', sciXp ? '+' + sciXp + ' Scientist XP today' : 'XP for noticing, not for perfect'));
    card.appendChild(head);
    let any = false;
    // 3-hour check
    for (const m of threeHour()) {
      any = true;
      const id = String(Math.round(m.t / MIN));
      const row = el('div', 'quest');
      row.appendChild(el('span', 'q-ic', '⏱️'));
      const mid = el('div', 'grow'); mid.appendChild(el('div', 'q-text', '3-hour check: how did ' + (m.notes || Math.round(m.carbs) + ' g') + ' land?')); mid.appendChild(el('div', 'muted small', 'Eaten ' + C.clockTime(m.t) + ' · +20 Scientist XP'));
      row.appendChild(mid);
      const b = el('button', 'btn slim primary', 'Check'); b.type = 'button';
      b.addEventListener('click', () => {
        const pre = nearMg(m.t), cur = C.entries[0] && Date.now() - C.entries[0].t < 15 * MIN ? C.entries[0] : null;
        J.checks[id] = { t: m.t, pre: pre ? pre.mg : null, now: cur ? cur.mg : null }; save();
        award({ id: 'chk:' + id, label: '3-hour post-meal check', xp: 20, icon: '⏱️', sci: true });
        Gm.toast(pre && cur ? '⏱️ Started ' + C.fmtBG(pre.mg) + ', now ' + C.fmtBG(cur.mg) + ' (' + fmtD(cur.mg - pre.mg) + ') · +20 XP' : '⏱️ Checked! +20 XP');
      });
      row.appendChild(b); card.appendChild(row);
    }
    // spikes & dips to look into: the app has already noted what it can see
    const W = Wh();
    const tagged = new Set(J.tags.map((t) => t.id));
    const open = W ? swings().filter((s) => !tagged.has(s.id)).slice(0, 2) : [];
    for (const sw of open) {
      any = true;
      const ctx = W.liveContext(sw);
      const box = el('div', 'lab-sw');
      box.appendChild(el('div', 'q-text', (sw.kind === 'spike' ? '📈 Spike to ' : '📉 Dip to ') + C.fmtBG(sw.mg) + ' at ' + C.clockTime(sw.t)));
      const auto = W.flagLines(ctx);
      box.appendChild(el('div', 'lab-auto small', auto.length ? 'Auto-noted: ' + auto.join(' · ') : 'Nothing unusual in your logs around this one.'));
      box.appendChild(el('div', 'muted small', 'Anything else going on? Pick any that fit.'));
      const sel = labSel[sw.id] || (labSel[sw.id] = new Set());
      const chips = el('div', 'lab-chips chips');
      const chip = (k) => {
        const l = W.labelOf(k);
        const c = el('button', 'chip' + (sel.has(k) ? ' on' : ''), l[0] + ' ' + l[1]); c.type = 'button'; c.setAttribute('aria-pressed', String(sel.has(k)));
        c.addEventListener('click', () => { if (sel.has(k)) sel.delete(k); else sel.add(k); renderLab(); });
        return c;
      };
      const P = W.PICKS[sw.kind];
      P.main.forEach((k) => chips.appendChild(chip(k)));
      if (labMore[sw.id]) P.more.filter((k) => !ctx.flags.includes(k)).forEach((k) => chips.appendChild(chip(k)));
      else { const m = el('button', 'chip', 'More…'); m.type = 'button'; m.addEventListener('click', () => { labMore[sw.id] = true; renderLab(); }); chips.appendChild(m); }
      box.appendChild(chips);
      const row = el('div', 'lab-row');
      const none = el('button', 'btn slim', '❓ Nothing I can think of'); none.type = 'button'; none.addEventListener('click', () => logSwing(sw, [], ctx)); row.appendChild(none);
      if (sel.size) { const sv = el('button', 'btn slim primary', 'Save · +15 XP'); sv.type = 'button'; sv.addEventListener('click', () => logSwing(sw, Array.from(sel), ctx)); row.appendChild(sv); }
      box.appendChild(row);
      box.appendChild(el('div', 'muted small', '+15 Scientist XP · saved as a note in Nightscout'));
      card.appendChild(box);
    }
    if (!any) card.appendChild(el('p', 'muted small', 'Nothing to look into right now. When you go over ' + C.fmtBG(180) + ' or under ' + C.fmtBG(72) + ', the app notes what it can see and you add the rest for +15 XP. A 3-hour check pops up after meals (+20).'));
    if (J.tags.length) { const go = el('button', 'link small', 'See what keeps causing these in Trends →'); go.type = 'button'; go.addEventListener('click', () => C.go('trends')); card.appendChild(go); }
    const ids = [];
    for (let i = J.tags.length - 1; i >= 0 && ids.length < 3; i--) if (!ids.includes(J.tags[i].id)) ids.push(J.tags[i].id);
    if (ids.length) {
      const d = el('details', 'lab-log'); d.appendChild(el('summary', null, 'Your observations (' + new Set(J.tags.map((t) => t.id)).size + ')'));
      for (const id of ids) {
        const rows = J.tags.filter((t) => t.id === id), f = rows[0];
        const picked = rows.filter((r) => !r.auto).map((r) => { const l = W ? W.labelOf(r.tag) : ['🏷️', r.tag]; return l[0] + ' ' + l[1]; }).join(', ');
        d.appendChild(el('div', 'small', picked + ' · ' + f.kind + ' to ' + C.fmtBG(f.mg) + ' · ' + new Date(f.t).toLocaleDateString([], { month: 'short', day: 'numeric' })));
      }
      card.appendChild(d);
    }
  }

  // ---------- 🩺 care team prep ----------
  const PREP_EVERY = 25 * DAY;
  function prepDue () {
    if (!J.prep) return true;
    if (Date.now() - keyToTime(J.prep) >= PREP_EVERY) return true;
    if (J.visit) { const v = Date.parse(J.visit + 'T12:00'); if (v - Date.now() <= 7 * DAY && v > Date.now() && keyToTime(J.prep) < v - 10 * DAY) return true; }
    return false;
  }
  function renderPrep () {
    const card = $('prep-card'); if (!card) return;
    card.textContent = '';
    const due = prepDue();
    const head = el('div', 'card-head'); head.appendChild(el('h2', null, '🩺 Care team prep')); head.appendChild(el('span', 'muted small', due ? '+100 XP' : '✅ done ' + new Date(keyToTime(J.prep)).toLocaleDateString([], { month: 'short', day: 'numeric' })));
    card.appendChild(head);
    card.appendChild(el('p', 'muted small', 'One tap builds a summary for your diabetes educator or endo: overnight basal drift, how far 1 u drops you by time of day, carb ratio accuracy and your finished experiments. Monthly, or the week before a visit.'));
    const row = el('div', 'prep-row');
    const lab = el('label', 'field'); lab.appendChild(el('span', null, 'Next visit'));
    const inp = el('input'); inp.type = 'date'; inp.value = J.visit || ''; inp.addEventListener('change', () => { J.visit = inp.value; save(); renderPrep(); });
    lab.appendChild(inp); row.appendChild(lab);
    const b = el('button', 'btn' + (due ? ' primary' : ''), '📋 Build my summary'); b.type = 'button'; b.addEventListener('click', openSummary);
    row.appendChild(b); card.appendChild(row);
  }
  async function buildSummary () {
    const I = window.CGMHubInsights, X = window.CGMHubExplore, V = window.CGMHubVerdicts, B = window.CGMHubBasal;
    const b = Date.now(), a = b - 14 * DAY;
    const d = await I.loadData(a, b);
    const ev = X.events(d.series, d.trs);
    const L = C.toMg(C.S.low), H = C.toMg(C.S.high);
    const out = { range: new Date(a).toLocaleDateString() + ' – ' + new Date(b).toLocaleDateString(), sections: [] };
    const ser = d.series;
    if (ser.length) {
      const tir = ser.filter((p) => p.mg >= L && p.mg <= H).length / ser.length, below = ser.filter((p) => p.mg < L).length / ser.length;
      out.sections.push(['🎯 Glucose (14 days)', ['Time in range ' + pct(tir) + ' · below ' + pct(below) + ' · average ' + C.fmtBG(ser.reduce((s, p) => s + p.mg, 0) / ser.length)]]);
    }
    // basal
    const nights = [];
    if (B) for (let i = 1; i <= 14; i++) { const d0 = keyToTime(dayKey(b - i * DAY + 2 * HOUR)); try { const r = B.checkNight(d0, ser, d.trs); if (r && r.drift != null && r.state !== 'skip') nights.push(r); } catch (e) { /* skip */ } }
    out.sections.push(['🌙 Overnight basal (clean nights)', nights.length
      ? ['Clean nights: ' + nights.length + ' · median drift ' + fmtD(median(nights.map((n) => n.drift))) + ' per night', 'Flat ' + nights.filter((n) => n.state === 'flat').length + ' · rising ' + nights.filter((n) => n.state === 'rising').length + ' · falling ' + nights.filter((n) => n.state === 'falling').length + ' · went low ' + nights.filter((n) => n.state === 'low').length]
      : ['No clean nights in the last 2 weeks (food or rapid insulin too close to bedtime).']]);
    if (V) {
      const isf = V.byBlock(ev.filter((e) => e.kind === 'corr'), (l) => { const r = V.isfVerdict(l); return { n: r.clean.length, all: l.length, perU: r.perU, isf: r.isf }; });
      out.sections.push(['💧 Drop per unit (corrections, by time of day)', isf.length ? isf.map((x) => x.label + ': ' + (x.perU != null ? '1 u ≈ ' + C.fmtBG(x.perU).replace(/[^\d.,]+$/, '') + ' drop' + (x.isf ? ' (setting ' + C.fmtBG(x.isf).replace(/[^\d.,]+$/, '') + ')' : '') : 'no clean corrections') + ' · ' + x.n + ' clean of ' + x.all) : ['No corrections logged in the last 2 weeks.']]);
      const icr = V.byBlock(ev.filter((e) => e.kind === 'meal' || e.kind === 'mealcorr'), (l) => { const r = V.icrVerdict(l); const ok = r.clean.filter((x) => !x.o.lowInterrupted && x.o.delta != null && Math.abs(x.o.delta) <= V.T.fitBand).length; return { n: r.clean.length, ok, lows: r.wider.lows, all: r.wider.n }; });
      out.sections.push(['🍽️ Carb ratio accuracy (by time of day)', icr.length ? icr.map((x) => x.label + ': ' + (x.n ? x.ok + ' of ' + x.n + ' clean meals landed within ' + C.fmtBG(V.T.fitBand).replace(/[^\d.,]+$/, '') + ' of the start' : 'no clean meals') + ' · ' + x.lows + ' of ' + x.all + ' meals went low or near-low') : ['No meals with insulin logged in the last 2 weeks.']]);
    }
    const exps = experiments().filter((e) => e.finished || Object.keys(e.days || {}).length);
    out.sections.push(['🧪 Experiments', exps.length ? exps.slice(-5).map((e) => e.title + ' (' + Object.keys(e.days || {}).length + '/7 days' + (e.finished ? '' : ', running') + ')' + (e.score && e.score.exp && e.score.exp.n ? ': peak ' + (e.score.base.peak != null ? fmtD(e.score.base.peak) : '–') + ' → ' + (e.score.exp.peak != null ? fmtD(e.score.exp.peak) : '–') + ', post-meal lows ' + pct(e.score.base.lowRate) + ' → ' + pct(e.score.exp.lowRate) + ', TIR ' + (e.score.base.tir != null ? pct(e.score.base.tir) : '–') + ' → ' + (e.score.exp.tir != null ? pct(e.score.exp.tir) : '–') : '')) : ['None yet.']]);
    const tags = J.tags.filter((t) => t.t >= a);
    if (tags.length) { const c = {}; tags.forEach((t) => { c[t.tag] = (c[t.tag] || 0) + 1; }); out.sections.push(['🏷️ What I noticed (tags)', [Object.entries(c).sort((x, y) => y[1] - x[1]).map(([k, n]) => { const tt = window.CGMHubWhy ? window.CGMHubWhy.labelOf(k) : ['', k]; return tt[1] + ' ×' + n; }).join(' · ')]]); }
    out.text = 'CGM Hub summary (' + out.range + ')\n\n' + out.sections.map(([h, lines]) => h + '\n' + lines.map((l) => '• ' + l).join('\n')).join('\n\n') + '\n\nUnits: ' + C.unitLabel() + '. Made with CGM Hub. Not medical advice.';
    return out;
  }
  async function openSummary () {
    const m = el('div', 'modal'); const card = el('div', 'modal-card prep-modal');
    const close = () => m.remove();
    m.addEventListener('click', (e) => { if (e.target === m) close(); });
    const head = el('div', 'card-head'); head.appendChild(el('h2', null, '🩺 Summary for your care team'));
    const x = el('button', 'link', 'Done'); x.type = 'button'; x.addEventListener('click', close); head.appendChild(x);
    card.appendChild(head);
    const body = el('div', 'prep-body', 'Building…'); card.appendChild(body);
    m.appendChild(card); document.body.appendChild(m);
    let s;
    try { s = await buildSummary(); } catch (e) { body.textContent = 'Couldn’t load your data right now. Try again in a minute.'; return; }
    body.textContent = '';
    body.appendChild(el('div', 'muted small', s.range));
    for (const [h, lines] of s.sections) { body.appendChild(el('h3', null, h)); const ul = el('ul', 'small'); lines.forEach((l) => ul.appendChild(el('li', null, l))); body.appendChild(ul); }
    const btns = el('div', 'prep-btns');
    const done = () => {
      const due = prepDue();
      J.prep = todayKey(); save();
      if (due) { const xp = award({ id: 'prep:' + todayKey(), label: 'Care team prep', xp: 100, icon: '🩺' }); if (xp) { Gm.confetti(); Gm.toast('🩺 Ready for your visit! +100 XP'); } }
      renderPrep();
    };
    const share = el('button', 'btn primary', navigator.share ? '📤 Share' : '📋 Copy'); share.type = 'button';
    share.addEventListener('click', async () => {
      try {
        if (navigator.share) await navigator.share({ title: 'CGM Hub summary', text: s.text });
        else { await navigator.clipboard.writeText(s.text); Gm.toast('📋 Copied. Paste it in an email or message.'); }
        done();
      } catch (e) {
        try { await navigator.clipboard.writeText(s.text); Gm.toast('📋 Copied.'); done(); } catch (e2) { const ta = el('textarea', 'prep-ta'); ta.value = s.text; body.appendChild(ta); ta.select(); Gm.toast('Select all and copy the text below.'); done(); }
      }
    });
    btns.appendChild(share);
    const rep = el('button', 'btn', '📄 Full doctor report'); rep.type = 'button'; rep.setAttribute('data-report', ''); rep.addEventListener('click', () => { done(); close(); });
    btns.appendChild(rep);
    card.appendChild(btns);
  }

  // ---------- 🏅 pattern mastery badges ----------
  function smoothRun () {
    const byDay = {};
    for (const m of Object.values(J.meals)) if (m.slot === 'lunch') { const k = dayKey(m.t); byDay[k] = (byDay[k] !== false) && !m.low; }
    return bestRun(byDay);
  }
  const doneExps = () => experiments().filter((e) => e.finished && e.success).length;
  Gm.BADGES.push(
    ['smooth', '🛬', 'Smooth Landing', '3 days in a row with no post-lunch lows', () => smoothRun() >= 3],
    ['prebolus', '⏱️', 'Pre-Bolus Pro', '5 dinners with a 1 h peak under ' + fmtD(54) + ' ' + C.unitLabel(), () => Object.values(J.meals).filter((m) => m.slot === 'dinner' && m.peak1 != null && m.peak1 < 54).length >= 5],
    ['synced', '🌸', 'Cycle Synced', 'Tag luteal + follicular shifts across a full cycle', () => J.tags.some((t) => t.tag === 'luteal') && J.tags.some((t) => t.tag === 'follicular') && periodsN() >= 2],
    ['datasci', '🔬', 'Data Scientist', 'Finish 3 seven-day experiments', () => doneExps() >= 3],
    ['curious', '🧐', 'Curious mind', 'Tag 10 spikes or dips', () => new Set(J.tags.map((t) => t.id)).size >= 10],
    ['careteam', '🩺', 'Care team ready', 'Build a care team summary', () => !!J.prep],
    ['summit', '🏔️', 'Summit', 'Finish all 5 journey chapters', () => doneN() >= CH.length],
  );

  // ---------- wiring ----------
  function render () {
    renderJourney(); renderCamp(); renderBossPicker(); renderLab(); renderPrep();
    refresh(false);
  }
  C.hooks.view.push((v) => { if (v === 'game') refresh(false); });
  window.CGMHubJourney = { render, renderBoss, scoreBoss, awardsFor, stage, refresh, suggestions, CH, get state () { return J; }, _ingest: ingest, _check: checkChapters };
})();
