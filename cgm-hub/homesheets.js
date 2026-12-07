/* CGM Hub: bottom sheets for the home screen.
 * - the red/amber alert banner ("Could go low in ~5 min"): why, what to try, Log / Remind me
 * - each bubble on the glucose chart: bolus, food, low treat, long-acting, meds
 * - the chart legend (the ⓘ in the chart's corner) */
(function () {
  'use strict';
  const C = window.CGMHubCore;
  if (!C) return;
  const { $, el, sv, MIN, HOUR, DAY } = C;
  const r1 = (x) => Math.round(x * 10) / 10;

  let modal = null, card = null, lastFocus = null;
  function build () {
    modal = el('div', 'modal sheet-modal hs-modal');
    modal.id = 'home-sheet';
    modal.hidden = true;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    card = el('div', 'modal-card sheet-card hs-card');
    modal.appendChild(card);
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && modal && !modal.hidden) close(); });
    document.body.appendChild(modal);
  }
  function open (title, fill, cls) {
    if (!modal) build();
    lastFocus = document.activeElement;
    card.textContent = '';
    card.className = 'modal-card sheet-card hs-card ' + (cls || '');
    card.appendChild(el('div', 'hs-grab'));
    const head = el('div', 'sheet-head');
    const h = el('h2', null, title); h.id = 'hs-title';
    const x = el('button', 'link', 'Close'); x.type = 'button'; x.addEventListener('click', close);
    head.appendChild(h); head.appendChild(x);
    card.appendChild(head);
    modal.setAttribute('aria-labelledby', 'hs-title');
    fill(card);
    modal.hidden = false;
    x.focus();
  }
  function close () {
    if (!modal) return;
    modal.hidden = true;
    if (lastFocus && lastFocus.focus) try { lastFocus.focus(); } catch (e) { /* ignore */ }
  }
  function toast (text) {
    const tb = $('toasts'); if (!tb) return;
    const t = el('div', 'toast', text); tb.appendChild(t); setTimeout(() => t.remove(), 4000);
  }
  function btn (label, cls, fn) {
    const b = el('button', 'btn ' + (cls || ''), label); b.type = 'button'; b.addEventListener('click', fn); return b;
  }
  const row = (...kids) => { const r = el('div', 'hs-actions'); kids.forEach((k) => k && r.appendChild(k)); return r; };
  const line = (text, cls) => el('div', 'hs-line ' + (cls || ''), text);
  const bg = (mg) => C.fmtBG(mg) + ' ' + C.unitLabel();
  const at = (t) => C.clockTime(t);

  // ---------- the alert banner ----------
  function openLowTreat () {
    close();
    C.go('log');
    if (window.CGMHubLogHub) window.CGMHubLogHub.openSheet('lowtreat');
  }
  async function remind () {
    if (!window.CGMHubLowTreat) return;
    const native = await window.CGMHubLowTreat.recheck();
    toast(native ? '⏳ 15-minute timer started in your Clock app' : '⏳ I’ll remind you in 15 minutes (keep CGM Hub open)');
    close();
  }
  function reasons (info) {
    const out = [];
    const ob = C.onBoard();
    const now = Date.now();
    if (info.kind === 'high' || info.kind === 'highnow') {
      if (ob.cob > 0.5) out.push('🍽️ ' + Math.round(ob.cob) + 'g of food still absorbing');
      if (ob.iob > 0.05) out.push('💉 ' + ob.iob.toFixed(1) + 'u of insulin still working');
      else out.push('💉 No rapid insulin on board');
    } else {
      if (ob.iob > 0.05) out.push('💉 ' + ob.iob.toFixed(1) + 'u active insulin still working');
      const treat = C.treatments.find((t) => t.t <= now && now - t.t < 2 * HOUR && C.badgesFor(t).some((b) => b[0] === 'treat'));
      if (treat) out.push('🍬 ' + Math.round(treat.carbs) + 'g treat from ' + at(treat.t) + (ob.items.some((i) => i.t === treat) ? ' still absorbing' : ' wearing off'));
      if (ob.cob > 0.5 && !(treat && ob.items.length === 1)) out.push('🍽️ ' + Math.round(ob.cob) + 'g of food still to absorb (that helps)');
    }
    const cur = info.cur;
    if (cur) {
      const lo = C.toMg(C.S.low), hi = C.toMg(C.S.high);
      const prev = C.entries.find((e) => cur.t - e.t >= 14 * MIN && cur.t - e.t <= 20 * MIN);
      const dir = prev ? cur.mg - prev.mg : 0;
      if (info.kind === 'low' && cur.mg >= lo) out.push((dir < 0 ? '📉 Drifting down' : '➡️ Fairly steady') + ' with a ' + C.fmtBG(cur.mg - lo) + ' buffer above your low line');
      if (info.kind === 'high' && cur.mg <= hi) out.push((dir > 0 ? '📈 Rising' : '➡️ Fairly steady') + ', ' + C.fmtBG(hi - cur.mg) + ' below your high line');
    }
    return out;
  }
  function alert (info) {
    if (!info) return;
    if (info.kind === 'stale') {
      open('⏱️ No new reading', (c) => {
        c.appendChild(line('The last reading came in ' + C.durText(info.ageMs) + ' ago.'));
        c.appendChild(line('Check your sensor, your phone’s Bluetooth, and the app that sends readings to Nightscout.', 'muted'));
        c.appendChild(row(btn('🔄 Check again', 'primary', () => { close(); C.refresh(true); })));
      }, 'hs-warn');
      return;
    }
    const low = info.kind === 'low' || info.kind === 'lownow';
    const fc = info.fc || [];
    const ext = fc.length ? fc.reduce((m, p) => (low ? p.mg < m.mg : p.mg > m.mg) ? p : m, fc[0]) : null;
    const mins = info.hit ? Math.max(1, Math.round((info.hit.t - Date.now()) / MIN)) : 0;
    const title = info.kind === 'lownow' ? '🩸 You’re low: ' + bg(info.cur.mg)
      : info.kind === 'low' ? '⚠️ Could go low in ~' + mins + ' min'
        : '⚠️ Could go high in ~' + mins + ' min';
    open(title, (c) => {
      if (ext && info.kind !== 'lownow') c.appendChild(line('Est. ' + bg(ext.mg) + ' by ' + at(ext.t), 'hs-est'));
      const ul = el('ul', 'hs-why');
      reasons(info).forEach((r) => ul.appendChild(el('li', null, r)));
      if (ul.children.length) c.appendChild(ul);
      const tryBox = el('div', 'hs-try');
      if (low) {
        tryBox.appendChild(el('b', null, info.kind === 'lownow' ? 'Treat now: 15g fast sugar' : 'Try: Low treat (5–15g)'));
        tryBox.appendChild(el('p', null, info.kind === 'lownow'
          ? 'Juice, glucose tabs or candy. Re-check in 15 minutes.'
          : 'Choose fast-acting sugar to slow the drift, or wait if you feel steady.'));
        c.appendChild(tryBox);
        c.appendChild(row(btn('🍬 Log a treat', 'primary', openLowTreat), btn('⏳ Remind me (15 min)', '', remind)));
      } else {
        tryBox.appendChild(el('b', null, 'Try: check if you need a correction'));
        tryBox.appendChild(el('p', null, 'The calculator counts the insulin already on board, so you don’t stack doses. A short walk can help too.'));
        c.appendChild(tryBox);
        c.appendChild(row(btn('🧮 Open calculator', 'primary', () => { close(); C.go('calc'); }), btn('⏳ Remind me (15 min)', '', remind)));
      }
      c.appendChild(el('p', 'muted small', info.smart ? 'Forecast from your insulin, carbs and trend.' : 'Forecast from your recent trend only. Add your carb ratio and sensitivity in Settings for a smarter one.'));
    }, low ? 'hs-low' : 'hs-high');
  }

  // ---------- the chart legend ----------
  function legend () {
    open('Chart legend', (c) => {
      const g = el('div', 'hs-legend');
      [['ev-med', '💊', 'Pill / meds'], ['ev-treat', '🍬', 'Low treat'], ['ev-ins', '💉', 'Bolus (rapid insulin)'], ['ev-carb', '🍽️', 'Food'], ['ev-basal', '🌙', 'Long-acting']]
        .forEach(([k, ic, t]) => { const r = el('div', 'hs-leg'); r.appendChild(el('span', 'hs-chip ' + k, ic)); r.appendChild(el('span', null, t)); g.appendChild(r); });
      [['seg-low', 'Low'], ['seg-in', 'In range'], ['seg-high', 'High']]
        .forEach(([k, t]) => { const r = el('div', 'hs-leg'); r.appendChild(el('span', 'hs-sw ' + k)); r.appendChild(el('span', null, t)); g.appendChild(r); });
      const f = el('div', 'hs-leg'); f.appendChild(el('span', 'hs-sw sw-fc')); f.appendChild(el('span', null, 'Forecast')); g.appendChild(f);
      c.appendChild(g);
      c.appendChild(el('p', 'muted small', 'The line after a bubble shows how long it keeps working: insulin until it’s used up, food until it’s absorbed, long-acting for a day. An arrow means it’s still going. Tap any bubble for details.'));
    });
  }

  // ---------- chart bubbles ----------
  function actions (c, t) {
    if (!t || !t._id) return;
    c.appendChild(row(
      btn('✏️ Edit log', '', () => { close(); if (window.CGMHubEdit) window.CGMHubEdit.open(t); }),
      btn('🗑️ Delete log', 'danger', async () => {
        if (!window.confirm('Delete this log?')) return;
        try { await C.apiDeleteTreatment(t._id); toast('🗑️ Deleted'); close(); C.refresh(true); } catch (e) { toast('⚠️ ' + e.message); }
      })));
  }
  function curve (t, dia) {
    const W = 300, H = 70, pad = 4;
    const iobOne = window.CGMHub && window.CGMHub.iobOne;
    const s = sv('svg', { viewBox: `0 0 ${W} ${H}`, class: 'hs-curve', role: 'img', 'aria-label': 'Active insulin curve' });
    if (!iobOne) return s;
    const total = dia * 60;
    // activity = how fast insulin is being used = the drop in insulin on board
    const act = (m) => Math.max(0, iobOne(1, m, dia) - iobOne(1, m + 5, dia));
    let peak = 0; for (let m = 0; m <= total; m += 5) peak = Math.max(peak, act(m));
    const X = (m) => pad + (m / total) * (W - 2 * pad), Y = (v) => H - pad - (peak ? v / peak : 0) * (H - 2 * pad - 8);
    let d = 'M' + X(0) + ' ' + Y(0);
    for (let m = 5; m <= total; m += 5) d += ' L' + X(m) + ' ' + Y(act(m));
    s.appendChild(sv('path', { d: d + ` L${X(total)} ${H - pad} L${X(0)} ${H - pad}Z`, class: 'hs-curve-fill' }));
    s.appendChild(sv('path', { d, class: 'hs-curve-line' }));
    const nowM = (Date.now() - t.t) / MIN;
    if (nowM >= 0 && nowM <= total) {
      s.appendChild(sv('line', { x1: X(nowM), x2: X(nowM), y1: 4, y2: H - pad, class: 'hs-curve-now' }));
      s.appendChild(sv('text', { x: Math.min(W - 24, X(nowM) + 4), y: 12, class: 'hs-curve-txt' }, 'now'));
    }
    return s;
  }
  function bolus (e) {
    const t = e.t, raw = t.raw || {};
    const dia = Number(C.S.dia) || 4;
    open('💉 ' + r1(t.insulin) + 'u ' + (C.S.rapidName || 'rapid insulin'), (c) => {
      c.appendChild(line('🕒 ' + at(t.t) + (raw.preBolusMin && raw.forMeal ? ' · ' + raw.preBolusMin + 'm pre-bolus for your ' + at(Date.parse(raw.forMeal)) + ' meal' : '')));
      const carbs = t.carbs || Number(raw.forMealCarbs) || 0;
      const mealAt = raw.forMeal ? new Date(raw.forMeal) : new Date(t.t);
      const ratio = C.valueNow && C.valueNow('ratio', mealAt);
      const isf = C.valueNow && C.valueNow('isf', new Date(t.t));
      if (carbs && ratio && ratio.v > 0) {
        const food = Math.min(t.insulin, carbs / ratio.v);
        const corr = r1(t.insulin - food);
        const split = el('div', 'hs-split');
        const box = (ic, label, val, sub) => { const b = el('div', 'hs-box'); b.appendChild(el('div', 'hs-box-l', ic + ' ' + label)); b.appendChild(el('div', 'hs-box-v', val)); if (sub) b.appendChild(el('div', 'hs-box-s', sub)); split.appendChild(b); };
        box('🍽️', 'food', r1(food) + 'u', Math.round(carbs) + 'g @ 1:' + r1(ratio.v) + ' ICR');
        if (Math.abs(corr) >= 0.1) box('🎯', corr > 0 ? 'correction' : 'reduced', (corr > 0 ? '' : '−') + Math.abs(corr) + 'u', raw.calcGlucose && isf ? raw.calcGlucose + ' ' + C.unitLabel() + ' @ ' + isf.v + ' ISF' : '');
        c.appendChild(split);
      } else if (!carbs) {
        c.appendChild(line('🎯 Correction' + (raw.calcGlucose ? ' from ' + raw.calcGlucose + ' ' + C.unitLabel() : '') + (isf ? ' · ISF ' + isf.v : '')));
      }
      if (raw.doseReason) c.appendChild(line(String(raw.doseReason), 'muted small'));
      const peakM = 75 * dia / 3;
      const p0 = t.t + (peakM - 30) * MIN, p1 = t.t + (peakM + 30) * MIN;
      c.appendChild(line('🕒 ' + at(p0) + ' – ' + at(p1) + ' · peak action window'));
      c.appendChild(el('div', 'hs-sub', '📉 Active insulin curve'));
      c.appendChild(curve(t, dia));
      const left = C.onBoard().items.find((i) => i.t === t);
      c.appendChild(line('On board until ~' + at(t.t + dia * HOUR) + (left && left.iob > 0.05 ? ' · ' + left.iob.toFixed(1) + 'u left now' : '')));
      c.appendChild(el('div', 'hs-tip', Date.now() < p1
        ? '💡 Watch out: avoid stacking extra correction insulin until the peak passes.'
        : '💡 Past its peak. What’s left works more slowly.'));
      actions(c, t);
    }, 'hs-ins');
  }
  function food (e) {
    const t = e.t;
    const treat = e.kind === 'treat';
    open((treat ? '🍬 ' : '🍽️ ') + Math.round(t.carbs) + 'g ' + (t.notes || (treat ? 'low treat' : 'food')), (c) => {
      c.appendChild(line('🕒 ' + at(t.t) + ' · on board until ~' + at(e.end)));
      const bolusFor = C.treatments.find((b) => b !== t && b.insulin > 0 && !C.isBasal(b) && Math.abs(b.t - t.t) <= 45 * MIN);
      if (t.insulin > 0) c.appendChild(line('💉 ' + r1(t.insulin) + 'u with it'));
      else if (bolusFor && !treat) c.appendChild(line('💉 ' + r1(bolusFor.insulin) + 'u ' + (bolusFor.t < t.t ? Math.round((t.t - bolusFor.t) / MIN) + ' min pre-bolus' : 'at ' + at(bolusFor.t))));
      const fib = t.fiber || (t.nutrients && Number(t.nutrients.fiber)) || 0;
      if (t.protein || fib || t.fat) {
        const m = el('div', 'hs-macros');
        [['🍞', 'carbs', t.carbs], ['🫘', 'fibre', fib], ['🥩', 'protein', t.protein], ['🧈', 'fat', t.fat]].forEach(([ic, l, v]) => {
          const b = el('div', 'hs-mac'); b.appendChild(el('div', 'hs-mac-v', ic + ' ' + Math.round(v || 0) + 'g')); b.appendChild(el('div', 'hs-mac-l', l)); m.appendChild(b);
        });
        c.appendChild(m);
        if (!treat && t.carbs >= 15) {
          const slow = (t.protein || 0) + fib * 2 + (t.fat || 0) * 0.5;
          if (slow < t.carbs * 0.3) {
            const w = el('div', 'hs-flag fast');
            w.appendChild(el('b', null, '⚡ Fast-curve meal'));
            w.appendChild(el('p', null, 'Low protein and fibre means a quick rise and a faster drop. Watch for a dip around ' + at(t.t + 90 * MIN) + ' – ' + at(t.t + 120 * MIN) + '.'));
            c.appendChild(w);
            c.appendChild(el('div', 'hs-tip', '💡 Slow it down next time: add Greek yogurt, seeds or cheese.'));
          } else if (slow > t.carbs * 0.9) {
            const w = el('div', 'hs-flag slow');
            w.appendChild(el('b', null, '🐢 Slow-curve meal'));
            w.appendChild(el('p', null, 'Protein and fat slow things down, so a later rise around ' + at(t.t + 3 * HOUR) + ' is common.'));
            c.appendChild(w);
          }
        }
      } else if (!treat) {
        c.appendChild(el('p', 'muted small', 'Log food from the Food search to see fibre and protein here, plus whether it’s a fast- or slow-curve meal.'));
      }
      actions(c, t);
    }, treat ? 'hs-treat' : 'hs-carb');
  }
  function basal (e) {
    const t = e.t;
    open('🌙 ' + r1(t.insulin) + 'u ' + (C.S.basalName || 'long-acting'), (c) => {
      c.appendChild(line('🕒 ' + at(t.t)));
      c.appendChild(line('Active until ~' + new Date(t.t + DAY).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })));
      actions(c, t);
    }, 'hs-basal');
  }
  function meds (e) {
    open('💊 Meds · ' + at(e.start), (c) => {
      const ul = el('ul', 'ob-list');
      for (const m of e.group) {
        const li = el('li');
        const mid = el('div', 'grow');
        mid.appendChild(el('div', 'title', (m.medName || m.notes || 'Medication') + (m.medDose ? ' (' + m.medDose + ')' : '')));
        mid.appendChild(el('div', 'muted small', at(m.t)));
        li.appendChild(mid);
        ul.appendChild(li);
      }
      c.appendChild(ul);
      if (e.group.length === 1) actions(c, e.group[0]);
      else c.appendChild(el('p', 'muted small', 'To change one, tap it in Log → today’s list.'));
    }, 'hs-med');
  }
  function event (e) {
    if (!e) return;
    if (e.kind === 'ins') bolus(e);
    else if (e.kind === 'carb' || e.kind === 'treat') food(e);
    else if (e.kind === 'basal') basal(e);
    else if (e.kind === 'med') meds(e);
  }

  window.CGMHubHomeSheets = { alert, legend, event, close };
})();
