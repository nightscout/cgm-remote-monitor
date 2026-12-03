/* CGM Hub: 📄 Report for your doctor. One printable page for 14 / 30 / 90 days: time in range,
 * your typical day (AGP), lows, how each meal goes, corrections, your settings and the changes you
 * made (with your reasons), experiments, top patterns, and your own questions.
 * Print or Save as PDF (browser print, or the Android print dialog in the app), or copy as text. */
(function () {
  'use strict';
  const C = window.CGMHubCore;
  const I = window.CGMHubInsights;
  if (!C || !I) return;
  const { $, el, sv, MIN, HOUR, DAY } = C;
  const median = (a) => { a = a.filter((x) => x != null && isFinite(x)); if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const pct = (s, q) => s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))];
  const amt = (mg) => (C.mmol() ? (mg / C.MGDL_PER_MMOL).toFixed(1) : String(Math.round(mg)));
  const sg = (mg) => (mg == null ? '–' : (mg >= 0 ? '+' : '−') + amt(Math.abs(mg)));
  const dfmt = (t) => new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
  const Cap = window.Capacitor;
  const Printer = Cap && Cap.isNativePlatform && Cap.isNativePlatform() && Cap.Plugins ? Cap.Plugins.Print : null;
  let days = 14, modal = null, text = [];

  // ---------- numbers ----------
  function glucose (series, a, b) {
    const L = C.toMg(C.S.low), H = C.toMg(C.S.high);
    const n = series.length;
    if (!n) return null;
    const band = [0, 0, 0, 0, 0];
    let sum = 0, sum2 = 0;
    for (const p of series) { sum += p.mg; sum2 += p.mg * p.mg; band[p.mg < 54 ? 0 : p.mg < L ? 1 : p.mg <= H ? 2 : p.mg <= 250 ? 3 : 4]++; }
    const mean = sum / n, sd = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
    return { n, mean, cv: (sd / mean) * 100, gmi: 3.31 + 0.02392 * mean, band: band.map((x) => (x / n) * 100), active: Math.min(100, (n * 5 * MIN) / (b - a) * 100) };
  }
  function agp (series) {
    const bins = Array.from({ length: 48 }, () => []);
    for (const p of series) { const d = new Date(p.t); bins[d.getHours() * 2 + (d.getMinutes() >= 30 ? 1 : 0)].push(p.mg); }
    return bins.map((b) => { const s = b.sort((x, y) => x - y); return s.length >= 3 ? { p5: pct(s, 0.05), p25: pct(s, 0.25), p50: pct(s, 0.5), p75: pct(s, 0.75), p95: pct(s, 0.95) } : null; });
  }
  function agpSvg (bins) {
    const W = 640, Hh = 200, padL = 34, padR = 8, padT = 8, padB = 20;
    const L = C.toMg(C.S.low), H = C.toMg(C.S.high), lo = 40, hi = Math.max(300, ...bins.filter(Boolean).map((b) => b.p95));
    const x = (i) => padL + (i / 47) * (W - padL - padR);
    const y = (mg) => padT + (1 - (Math.min(hi, Math.max(lo, mg)) - lo) / (hi - lo)) * (Hh - padT - padB);
    const svg = sv('svg', { viewBox: `0 0 ${W} ${Hh}`, class: 'rp-agp', role: 'img', 'aria-label': 'Typical day glucose (AGP)' });
    svg.appendChild(sv('rect', { x: padL, y: y(H), width: W - padL - padR, height: y(L) - y(H), class: 'rp-band' }));
    for (const v of [54, L, H, 250]) { svg.appendChild(sv('line', { x1: padL, x2: W - padR, y1: y(v), y2: y(v), class: 'rp-grid' })); svg.appendChild(sv('text', { x: padL - 4, y: y(v) + 3, class: 'rp-y' }, C.fmtBG(v))); }
    for (let h = 0; h <= 24; h += 3) { const xi = padL + (h / 24) * (W - padL - padR); svg.appendChild(sv('text', { x: xi, y: Hh - 5, class: 'rp-x' }, h === 0 || h === 24 ? '12a' : h === 12 ? '12p' : h < 12 ? h + 'a' : (h - 12) + 'p')); }
    const runs = []; let cur = [];
    bins.forEach((b, i) => { if (b) cur.push([i, b]); else if (cur.length) { runs.push(cur); cur = []; } });
    if (cur.length) runs.push(cur);
    const band = (seg, a, b, cls) => svg.appendChild(sv('polygon', { class: cls, points: seg.map(([i, v]) => x(i) + ',' + y(v[b])).concat(seg.slice().reverse().map(([i, v]) => x(i) + ',' + y(v[a]))).join(' ') }));
    for (const seg of runs) {
      band(seg, 'p5', 'p95', 'rp-outer');
      band(seg, 'p25', 'p75', 'rp-inner');
      svg.appendChild(sv('polyline', { class: 'rp-med', points: seg.map(([i, v]) => x(i) + ',' + y(v.p50)).join(' ') }));
    }
    return svg;
  }

  // ---------- page ----------
  function section (root, title) { const s = el('section', 'rp-sec'); s.appendChild(el('h3', null, title)); root.appendChild(s); text.push('', title.replace(/^\S+\s/, '').toUpperCase()); return s; }
  function rows (sec, list, head) {
    const tb = el('table', 'rp-tbl');
    if (head) { const tr = el('tr'); head.forEach((h) => tr.appendChild(el('th', null, h))); tb.appendChild(el('thead')).appendChild(tr); text.push(head.join(' | ')); }
    const body = el('tbody');
    for (const r of list) { const tr = el('tr'); r.forEach((v) => tr.appendChild(el('td', null, v))); body.appendChild(tr); text.push(r.join(head ? ' | ' : ': ')); }
    tb.appendChild(body); sec.appendChild(tb);
  }
  function para (sec, t, cls) { sec.appendChild(el('p', cls || null, t)); text.push(t); }

  async function build (root) {
    text = [];
    root.textContent = '';
    root.appendChild(el('p', 'muted', 'Putting your report together…'));
    const b = Date.now(), a = b - days * DAY;
    let d, changes = [];
    try { d = await I.loadData(a, b); } catch (e) { root.textContent = ''; root.appendChild(el('p', null, 'Couldn’t load your data (offline?).')); return; }
    try { if (window.CGMHubChanges) changes = (await window.CGMHubChanges.list()).filter((c) => c.t >= a); } catch (e) { /* none */ }
    root.textContent = '';
    const u = C.unitLabel();
    const g = glucose(d.series, a, b);
    // header
    const hd = el('header', 'rp-head');
    hd.appendChild(el('h2', null, 'Diabetes report'));
    hd.appendChild(el('div', 'rp-sub', dfmt(a) + ' – ' + dfmt(b) + ' · ' + days + ' days' + (g ? ' · CGM worn ' + Math.round(g.active) + '% of the time' : '')));
    root.appendChild(hd);
    text.push('DIABETES REPORT (CGM Hub)', dfmt(a) + ' – ' + dfmt(b) + ' · ' + days + ' days' + (g ? ' · CGM worn ' + Math.round(g.active) + '%' : ''));
    if (!g) { para(root, 'No CGM readings in this period.'); return; }

    // glucose
    let s = section(root, '📊 Glucose');
    const L = C.toMg(C.S.low), H = C.toMg(C.S.high);
    const names = ['Very low (<' + C.fmtBG(54) + ')', 'Low (' + C.fmtBG(54) + '–' + C.fmtBG(L) + ')', 'In range (' + C.fmtBG(L) + '–' + C.fmtBG(H) + ')', 'High (' + C.fmtBG(H) + '–' + C.fmtBG(250) + ')', 'Very high (>' + C.fmtBG(250) + ')'];
    const bar = el('div', 'rp-tir');
    g.band.slice().reverse().forEach((p, i) => { const k = 4 - i; const seg = el('div', 'rp-tir-' + k); seg.style.flexGrow = String(Math.max(p, 0.0001)); if (p >= 4) seg.textContent = Math.round(p) + '%'; bar.appendChild(seg); });
    const grid = el('div', 'rp-two');
    grid.appendChild(bar);
    const legend = el('div');
    s.appendChild(grid);
    rows(legend, names.map((n, i) => [n, (g.band[i] < 1 && g.band[i] > 0 ? '<1' : Math.round(g.band[i])) + '%']).reverse());
    rows(legend, [['Average', C.fmtBG(g.mean) + ' ' + u], ['GMI (est. A1c)', g.gmi.toFixed(1) + '%'], ['Variability (CV)', Math.round(g.cv) + '%' + (g.cv > 36 ? ' (high)' : '')]]);
    grid.appendChild(legend);
    para(s, 'Targets for most adults: in range over 70%, low under 4%, very low under 1%, CV 36% or less.', 'rp-note');

    s = section(root, '🕐 Typical day (AGP)');
    s.appendChild(agpSvg(agp(d.series)));
    para(s, 'Line = median. Dark band = middle 50% of days. Light band = 5th–95th percentile. Green = target range.', 'rp-note');

    // lows
    if (window.CGMHubLows) {
      const r = window.CGMHubLows.compute(d.series, d.trs);
      s = section(root, '🥴 Lows');
      if (!r.lows.length) para(s, 'No lows in this period.');
      else {
        rows(s, [
          ['Lows', r.lows.length + ' (' + (Math.round(r.perWeek * 10) / 10) + ' per week), ' + r.severe + ' under ' + C.fmtBG(54)],
          ['Time low', r.minutes + ' min total'],
          ['When', r.tod.filter((x) => x[2]).map((x) => x[1].replace(/^\S+\s/, '') + ' ' + x[2]).join(', ')],
          ['What came before', r.causes.map((x) => x[1].replace(/^\S+\s/, '') + ': ' + x[2]).join('; ')],
          ['Symptoms logged', r.symptoms.length ? r.symptoms.map(([n, c]) => n + ' ×' + c).join(', ') : 'none logged'],
          ['Usual treatment', r.grams != null ? Math.round(r.grams) + ' g fast carbs' + (r.back != null ? ', back in range in ~' + Math.round(r.back / MIN) + ' min' : '') + (r.used.length ? ', went high after ' + r.bounce + ' of ' + r.used.length : '') : '–'],
        ]);
      }
    }

    // meals + corrections
    const X = window.CGMHubExplore;
    if (X) {
      const ev = X.events(d.series, d.trs);
      const F = (o) => Object.assign({ kind: [], slot: [], tod: [], start: [], after: [] }, o);
      const mrows = [];
      for (const [slot, label] of [['breakfast', 'Breakfast'], ['lunch', 'Lunch'], ['dinner', 'Dinner'], ['snack', 'Snacks']]) {
        const l = X.filter(ev, F({ kind: ['meal', 'mealcorr'], slot: [slot] }));
        if (!l.length) continue;
        const m = X.summarize(l);
        mrows.push([label, String(l.length), m.carbs != null ? Math.round(m.carbs) + ' g' : '–', m.units != null ? Math.round(m.units * 10) / 10 + ' u' : '–', m.pre != null ? C.fmtBG(m.pre) : '–', sg(m.d[2]), sg(m.d[4]), Math.round(m.low * 100) + '%']);
      }
      if (mrows.length) {
        s = section(root, '🍽️ Meals');
        rows(s, mrows, ['Meal', 'n', 'Carbs', 'Insulin', 'Start', '2 h', '4 h', 'Went low']);
        para(s, 'Typical (median) values. 2 h / 4 h = change from the start, only counted until the next food or dose.', 'rp-note');
      }
      const corr = X.filter(ev, F({ kind: ['corr'] }));
      if (corr.length) {
        const m = X.summarize(corr);
        s = section(root, '💧 Corrections (insulin, no food)');
        rows(s, [['Corrections', String(corr.length) + ' (median ' + (m.units != null ? Math.round(m.units * 10) / 10 : '–') + ' u from ' + (m.pre != null ? C.fmtBG(m.pre) : '–') + ')'], ['1 unit actually dropped', m.perUnit != null ? amt(m.perUnit) + ' ' + u + ' (from ' + m.nPer + ')' : '–'], ['Correction factor set to', m.isf != null ? amt(m.isf) + ' ' + u : '–'], ['Went low after', Math.round(m.low * 100) + '%']]);
      }
    }

    // settings now + changes
    s = section(root, '⚙️ Settings in use now');
    const Ch = window.CGMHubChanges;
    const sched = C.S.sched || {};
    const set = [];
    if (Ch) {
      set.push(['Carb ratio (ICR)', sched.ratio && sched.ratio.length ? Ch.describe('ratio', sched.ratio) : C.S.ratio ? '1:' + C.S.ratio : '–']);
      set.push(['Correction (ISF)', sched.isf && sched.isf.length ? Ch.describe('isf', sched.isf) : C.S.isf ? C.S.isf + ' ' + u + '/u' : '–']);
      set.push(['Target', sched.target && sched.target.length ? Ch.describe('target', sched.target) : C.S.target + ' ' + u]);
    }
    set.push(['Range', C.fmtBG(L) + '–' + C.fmtBG(H) + ' ' + u]);
    if (C.S.basalUnits) set.push(['Long-acting', (C.S.basalName ? C.S.basalName + ' ' : '') + C.S.basalUnits + ' u']);
    if (C.S.dia) set.push(['Insulin duration', C.S.dia + ' h']);
    rows(s, set);
    if (changes.length && Ch) {
      s = section(root, '📜 Changes I made');
      rows(s, changes.slice().reverse().map((c) => [new Date(c.t).toLocaleDateString([], { day: 'numeric', month: 'short' }), (Ch.KINDS[c.what] || ['', c.what])[1] + (c.win ? ' (' + c.win + ')' : ''), (c.from || '?') + ' → ' + (c.to || '?'), [c.reasons.join(', '), c.note || c.notes].filter(Boolean).join(' · ') || (c.auto ? 'changed in settings' : '')]), ['Date', 'Setting', 'Change', 'Why']);
    }

    // experiments
    const G = window.CGMHubGame;
    if (G) {
      const ex = [].concat(G.experiment ? [G.experiment] : [], G.past || []).filter((e) => e && e.start && new Date(e.start).getTime() >= a - 7 * DAY);
      if (ex.length) {
        s = section(root, '🧪 Things I tried');
        rows(s, ex.map((e) => [e.start, (e.title || '') + (e.text ? ': ' + e.text : ''), e.finished ? (e.result || 'done') : 'ongoing']));
      }
    }

    // patterns
    try {
      const res = I.analyze(d.series, d.trs);
      const top = res.insights.slice().sort((x, y) => (y.sev || 0) - (x.sev || 0)).slice(0, 4);
      if (top.length) {
        s = section(root, '💡 Patterns');
        for (const p of top) { const li = el('p'); li.appendChild(el('b', null, p.title + '. ')); li.appendChild(document.createTextNode(p.what || '')); s.appendChild(li); text.push('- ' + p.title + '. ' + (p.what || '')); }
      }
    } catch (e) { /* patterns are optional */ }

    // my questions
    s = section(root, '📝 My notes & questions');
    const ta = el('textarea', 'rp-notes'); ta.rows = 4; ta.placeholder = 'e.g. Should I change my lunch ratio? I keep going low around 3 PM.';
    ta.value = C.S.reportNotes || '';
    const out = el('div', 'rp-notes-print'); out.textContent = ta.value;
    ta.addEventListener('input', () => { C.S.reportNotes = ta.value; out.textContent = ta.value; C.saveSettings(); });
    s.appendChild(ta); s.appendChild(out);
    root.appendChild(el('p', 'rp-foot', 'Made with CGM Hub from Nightscout data · ' + dfmt(Date.now())));
  }

  function ensure () {
    if (modal) return modal;
    modal = el('div', 'rp-modal');
    modal.id = 'report-modal';
    modal.hidden = true;
    modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', 'Report for your doctor');
    const bar = el('div', 'rp-actions');
    const close = el('button', 'link', '‹ Back'); close.type = 'button';
    close.addEventListener('click', () => { modal.hidden = true; document.body.classList.remove('rp-open'); });
    bar.appendChild(close);
    const seg = el('div', 'chips');
    for (const n of [14, 30, 90]) { const c = el('button', 'chip', n + ' days'); c.type = 'button'; c.dataset.n = n; c.addEventListener('click', () => { days = n; paint(); }); seg.appendChild(c); }
    bar.appendChild(seg);
    const pr = el('button', 'btn primary', '🖨️ Print / Save PDF'); pr.type = 'button';
    pr.addEventListener('click', async () => {
      const native = Cap && Cap.isNativePlatform && Cap.isNativePlatform();
      const has = native && Cap.isPluginAvailable ? Cap.isPluginAvailable('Print') : !!Printer;
      if (native && !has) { note('📲 Saving as PDF needs the newest CGM Hub app. Settings → Connections → Health Connect → “Get the Android app”, install it over this one, then try again. Or use 📋 Copy as text.'); return; }
      if (native) {
        try { await Printer.print({ name: 'CGM Hub report ' + new Date().toISOString().slice(0, 10) }); } catch (e) { note('Couldn’t open the print screen: ' + (e && e.message ? e.message : e) + '. Use 📋 Copy as text instead.'); }
        return;
      }
      try { window.print(); } catch (e) { note('This browser can’t print. Use 📋 Copy as text instead.'); }
    });
    const note = (t) => { let n = bar.querySelector('.rp-note-msg'); if (!n) { n = el('p', 'notice warn rp-note-msg'); bar.appendChild(n); } n.textContent = t; };
    const cp = el('button', 'btn', '📋 Copy as text'); cp.type = 'button';
    cp.addEventListener('click', async () => {
      const t = text.concat(C.S.reportNotes ? ['', 'MY NOTES & QUESTIONS', C.S.reportNotes] : []).join('\n');
      try { await navigator.clipboard.writeText(t); cp.textContent = '✅ Copied'; } catch (e) { const ta = el('textarea', 'ex-copy'); ta.value = t; ta.readOnly = true; bar.appendChild(ta); ta.select(); cp.textContent = 'Select all & copy below'; }
      setTimeout(() => { cp.textContent = '📋 Copy as text'; }, 2500);
    });
    const btns = el('div', 'rp-btns'); btns.appendChild(pr); btns.appendChild(cp); bar.appendChild(btns);
    modal.appendChild(bar);
    modal.appendChild(el('div', 'rp-page'));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.hidden) close.click(); });
    document.body.appendChild(modal);
    return modal;
  }
  function paint () {
    const m = ensure();
    m.querySelectorAll('.rp-actions .chip').forEach((c) => c.classList.toggle('on', Number(c.dataset.n) === days));
    build(m.querySelector('.rp-page'));
  }
  function open () { const m = ensure(); m.hidden = false; document.body.classList.add('rp-open'); m.scrollTop = 0; paint(); }

  document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('[data-report]')) open(); });
  window.CGMHubReport = { open, glucose, agp };
})();
