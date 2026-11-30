/* CGM Hub: small glucose charts. CGMHubMini.chart() draws a window of readings with the range band
 * and food / insulin markers; CGMHubMini.open() shows one in a sheet (from a pattern dot or a meal),
 * with everything logged in that window so you can see what else was going on. */
(function () {
  'use strict';
  const C = window.CGMHubCore;
  if (!C) return;
  const { el, sv, MIN, HOUR } = C;

  // series: [{t, mg}] ascending or not; trs: normalized treatments
  function chart (series, trs, a, b, opts) {
    opts = opts || {};
    const W = 320, H = opts.h || 130, padL = 26, padR = 6, padT = 8, padB = 30;
    const pts = series.filter((p) => p.t >= a && p.t <= b).sort((x, y) => x.t - y.t);
    const L = C.toMg(C.S.low), Hi = C.toMg(C.S.high);
    const lo = Math.min(40, ...pts.map((p) => p.mg)), hi = Math.max(250, ...pts.map((p) => p.mg));
    const x = (t) => padL + ((t - a) / (b - a)) * (W - padL - padR);
    const y = (mg) => padT + (1 - (mg - lo) / (hi - lo)) * (H - padT - padB);
    const svg = sv('svg', { viewBox: `0 0 ${W} ${H}`, class: 'mini-chart', role: 'img', 'aria-label': 'Glucose from ' + C.clockTime(a) + ' to ' + C.clockTime(b) });
    svg.appendChild(sv('rect', { x: padL, y: y(Hi), width: W - padL - padR, height: Math.max(0, y(L) - y(Hi)), class: 'mc-band' }));
    for (const v of [L, Hi]) {
      svg.appendChild(sv('line', { x1: padL, x2: W - padR, y1: y(v), y2: y(v), class: 'mc-line' }));
      svg.appendChild(sv('text', { x: padL - 3, y: y(v) + 3, class: 'mc-y' }, C.fmtBG(v)));
    }
    // hour ticks
    const step = b - a > 10 * HOUR ? 3 * HOUR : b - a > 5 * HOUR ? 2 * HOUR : HOUR;
    const first = new Date(a); first.setMinutes(0, 0, 0);
    for (let t = first.getTime() + HOUR; t < b; t += HOUR) {
      if (((t - first.getTime()) / HOUR) % (step / HOUR)) continue;
      svg.appendChild(sv('line', { x1: x(t), x2: x(t), y1: padT, y2: H - padB, class: 'mc-grid' }));
      svg.appendChild(sv('text', { x: x(t), y: H - padB + 11, class: 'mc-x' }, new Date(t).toLocaleTimeString([], { hour: 'numeric' }).replace(/\s?([AP])M/i, (m, p) => p.toLowerCase())));
    }
    if (opts.mark) svg.appendChild(sv('line', { x1: x(opts.mark), x2: x(opts.mark), y1: padT, y2: H - padB, class: 'mc-mark' }));
    // after this point something else (more food or another dose) was going on: grey it out
    if (opts.cut && opts.cut > a && opts.cut < b) {
      svg.appendChild(sv('rect', { x: x(opts.cut), y: padT, width: W - padR - x(opts.cut), height: H - padT - padB, class: 'mc-cut' }));
      svg.appendChild(sv('text', { x: x(opts.cut) + 3, y: padT + 9, class: 'mc-cut-t' }, 'not counted'));
    }
    // the line (broken across gaps > 15 min), with lows / highs coloured
    let d = '', prev = null;
    for (const p of pts) { d += (prev && p.t - prev.t <= 15 * MIN ? 'L' : 'M') + x(p.t).toFixed(1) + ' ' + y(p.mg).toFixed(1); prev = p; }
    if (d) svg.appendChild(sv('path', { d, class: 'mc-path' }));
    for (const p of pts) if (p.mg < L || p.mg > Hi) svg.appendChild(sv('circle', { cx: x(p.t), cy: y(p.mg), r: 1.8, class: p.mg < L ? 'mc-lo' : 'mc-hi' }));
    // food and insulin along the bottom
    const row1 = H - padB + 21;
    for (const t of trs) {
      if (t.t < a || t.t > b) continue;
      const bits = [];
      if (t.carbs > 0) bits.push(Math.round(t.carbs) + 'g');
      if (t.insulin > 0 && !C.isBasal(t)) bits.push(Math.round(t.insulin * 10) / 10 + 'u');
      if (!bits.length) continue;
      const cls = t.carbs > 0 && t.insulin > 0 ? 'mc-both' : t.carbs > 0 ? 'mc-carb' : 'mc-ins';
      svg.appendChild(sv('line', { x1: x(t.t), x2: x(t.t), y1: padT, y2: H - padB, class: 'mc-tr ' + cls }));
      svg.appendChild(sv('text', { x: x(t.t), y: row1, class: 'mc-tr-t ' + cls }, bits.join(' ')));
    }
    return svg;
  }

  // a sheet with the chart and the logs in that window
  let modal = null;
  function ensure () {
    if (modal) return modal;
    modal = el('div', 'modal center mini-modal');
    modal.hidden = true;
    modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true');
    const card = el('div', 'modal-card');
    const head = el('div', 'card-head');
    head.appendChild(el('h2', 'mm-title'));
    const x = el('button', 'link', 'Close'); x.type = 'button';
    x.addEventListener('click', () => { modal.hidden = true; });
    head.appendChild(x);
    card.appendChild(head);
    card.appendChild(el('div', 'muted small mm-sub'));
    card.appendChild(el('div', 'mm-chart'));
    card.appendChild(el('ul', 'mm-logs'));
    modal.appendChild(card);
    modal.addEventListener('click', (e) => { if (e.target === modal) modal.hidden = true; });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.hidden) modal.hidden = true; });
    document.body.appendChild(modal);
    return modal;
  }
  async function open (title, a, b, opts) {
    opts = opts || {};
    const m = ensure();
    m.querySelector('.mm-title').textContent = title;
    m.querySelector('.mm-sub').textContent = new Date(a).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }) + ' · ' + C.clockTime(a) + '–' + C.clockTime(b) + (opts.sub ? ' · ' + opts.sub : '');
    const box = m.querySelector('.mm-chart'), ul = m.querySelector('.mm-logs');
    box.textContent = ''; ul.textContent = '';
    box.appendChild(el('p', 'muted small', 'Loading…'));
    m.hidden = false;
    try {
      const I = window.CGMHubInsights;
      const d = await I.loadData(a - 30 * MIN, b + 30 * MIN);
      box.textContent = '';
      box.appendChild(chart(d.series, d.trs, a, b, { h: 170, mark: opts.mark, cut: opts.cut }));
      box.appendChild(el('div', 'mc-legend muted small', 'Shaded = in range · orange = food · blue = insulin · red dots = low'));
      const logs = d.trs.filter((t) => t.t >= a && t.t <= b).sort((x, y) => x.t - y.t);
      if (!logs.length) ul.appendChild(el('li', 'muted', 'Nothing logged in this window.'));
      for (const t of logs) {
        const li = el('li');
        li.appendChild(el('span', 'mm-time', C.clockTime(t.t)));
        li.appendChild(el('span', 'grow', C.treatmentLabel ? C.treatmentLabel(t) : t.eventType));
        const amt = [t.carbs > 0 ? Math.round(t.carbs) + ' g' : '', t.insulin > 0 ? Math.round(t.insulin * 10) / 10 + ' u' : ''].filter(Boolean).join(' · ');
        if (amt) li.appendChild(el('span', 'muted small', amt));
        if (C.tappable) C.tappable(li, t);
        ul.appendChild(li);
      }
    } catch (e) { box.textContent = ''; box.appendChild(el('p', 'muted', 'Couldn’t load readings for this time.')); }
  }

  window.CGMHubMini = { chart, open };
})();
