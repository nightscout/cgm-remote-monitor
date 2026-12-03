/* CGM Hub: 📅 Today. Reads your phone's calendar (Google Calendar syncs to it) in the Android app,
 * read-only, and shows what's left today on Home with diabetes prep tips: exercise, eating out,
 * alcohol, a busy lunch, driving, long days out, doctor visits. Nothing is uploaded anywhere. */
(function () {
  'use strict';
  const C = window.CGMHubCore;
  if (!C) return;
  const { $, el, MIN, HOUR, DAY } = C;
  const cap = window.Capacitor;
  const Cal = cap && cap.isNativePlatform && cap.isNativePlatform() && cap.Plugins ? cap.Plugins.Calendar : null;

  const RX = {
    exercise: /\b(gym|work ?out|run|running|jog|yoga|swim|swimming|hike|hiking|soccer|hockey|tennis|pilates|spin|cycl|bike|biking|dance|dancing|skat|ski|climb|crossfit|zumba|training|practice|game|match|walk)\b/i,
    food: /\b(lunch|dinner|brunch|breakfast|supper|restaurant|caf[eé]|coffee|party|birthday|bbq|barbecue|potluck|wedding|date night|pizza|picnic|dessert|cake|buffet|thanksgiving|christmas|feast)\b/i,
    alcohol: /\b(drinks?|bar|pub|beers?|wine|cocktails?|happy hour|brewery|night out)\b/i,
    drive: /\b(drive|driving|road ?trip|flight|fly|airport|travel|trip|train)\b/i,
    doctor: /\b(doctor|dr\.?|endo|endocrinolog\w*|diabet\w*|clinic|nurse|dietitian|appointment|appt|a1c|blood ?work|lab)\b/i,
    stress: /\b(exam|test|interview|presentation|present|deadline|review|performance)\b/i,
  };

  function tipsFor (ev) {
    const t = (ev.title + ' ' + (ev.location || '')).toLowerCase();
    const out = [];
    const dur = ev.end - ev.start;
    const hi = C.fmtBG(126) + ' ' + C.unitLabel();
    if (RX.exercise.test(t)) out.push(['🏃', 'Exercise: check first and have 15 g if you’re under ' + hi + '. Consider a smaller bolus at the meal before. Lows can come hours later, so check before bed.']);
    if (RX.food.test(t)) out.push(['🍽️', 'Eating out: look up the carbs ahead, and pre-bolus once the food is ordered.']);
    if (RX.alcohol.test(t)) out.push(['🍷', 'Alcohol can drop you hours later, even overnight. Eat with it and check before bed.']);
    if (RX.drive.test(t)) out.push(['🚗', 'Driving / travel: be above ' + C.fmtBG(90) + ' before you go, keep low treats and supplies with you.']);
    if (RX.doctor.test(t)) out.push(['🩺', 'Appointment: bring your 📄 doctor report (Trends tab).', 'report']);
    if (RX.stress.test(t)) out.push(['😬', 'Stress can push glucose up. Keep an eye on it.']);
    if (!ev.allDay && !RX.food.test(t)) {
      const d = new Date(ev.start); const noon = new Date(d).setHours(12, 0, 0, 0), one = new Date(d).setHours(13, 0, 0, 0);
      if (ev.start < one && ev.end > noon && dur >= 75 * MIN) out.push(['⏰', 'Busy over lunch: eat and bolus before, or bring something easy.']);
    }
    if (!ev.allDay && dur >= 3 * HOUR) out.push(['🎒', 'Long one: pack low treats, insulin and a snack.']);
    return out;
  }

  // all-day events come in UTC midnight; move them to local midnight
  function norm (e) {
    if (!e.allDay) return e;
    const d = new Date(e.start); const s = new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()).getTime();
    return Object.assign({}, e, { start: s, end: s + Math.max(1, Math.round((e.end - e.start) / DAY)) * DAY });
  }

  let cache = null, granted = null;
  async function load (force) {
    if (!Cal) return null;
    if (cache && !force && Date.now() - cache.at < 10 * MIN) return cache.list;
    const now = Date.now(); const d0 = new Date(); d0.setHours(0, 0, 0, 0);
    // late in the evening, show tomorrow morning too
    const end = new Date().getHours() >= 20 ? d0.getTime() + DAY + 12 * HOUR : d0.getTime() + DAY;
    const r = await Cal.events({ start: d0.getTime(), end });
    const list = (r.events || []).map(norm).filter((e) => e.end > now && e.start < end).sort((a, b) => (b.allDay - a.allDay) || a.start - b.start);
    cache = { at: Date.now(), list };
    return list;
  }

  const card = el('div', 'card cal-card'); card.hidden = true;
  function when (e) {
    if (e.allDay) return 'All day';
    const tm = C.clockTime(e.start);
    const tomorrow = new Date(e.start).getDate() !== new Date().getDate();
    if (e.start <= Date.now()) return 'Now';
    return (tomorrow ? 'Tmrw ' : '') + tm;
  }
  async function render () {
    if (!Cal) return;
    if (!card.parentNode) { const a = $('brief-open'); if (!a) return; a.parentNode.insertBefore(card, a.nextSibling); }
    if (C.S.calOn === false) { card.hidden = true; return; }
    if (granted == null) { try { granted = !!(await Cal.status()).granted; } catch (e) { granted = false; } }
    card.textContent = '';
    if (!granted || !C.S.calOn) {
      // invite to connect
      const head = el('div', 'card-head'); head.appendChild(el('h2', null, '📅 Today’s plan'));
      const x = el('button', 'link', '✕'); x.type = 'button'; x.setAttribute('aria-label', 'Not now');
      x.addEventListener('click', () => { C.S.calOn = false; C.saveSettings(); card.hidden = true; });
      head.appendChild(x); card.appendChild(head);
      card.appendChild(el('p', 'muted small', 'See what’s on your calendar today, with tips to prepare (gym, eating out, long meetings over lunch…). Read-only, stays on your phone.'));
      const b = el('button', 'btn primary slim', 'Connect my calendar'); b.type = 'button';
      b.addEventListener('click', connect);
      card.appendChild(b);
      card.hidden = false;
      return;
    }
    let list;
    try { list = await load(); } catch (e) { card.hidden = true; return; }
    const head = el('div', 'card-head'); head.appendChild(el('h2', null, '📅 Today'));
    head.appendChild(el('span', 'muted small', list.length ? list.length + ' to go' : ''));
    card.appendChild(head);
    if (!list.length) { card.appendChild(el('p', 'muted small', 'Nothing else on your calendar today. 🎉')); card.hidden = false; return; }
    const ul = el('ul', 'cal-list');
    let shown = 0;
    for (const e of list) {
      if (shown >= 6) break;
      shown++;
      const li = el('li');
      const row = el('div', 'cal-row');
      row.appendChild(el('span', 'cal-time', when(e)));
      row.appendChild(el('b', 'grow', e.title || '(no title)'));
      li.appendChild(row);
      for (const [ic, tx, act] of tipsFor(e)) {
        const tip = el(act ? 'button' : 'div', 'cal-tip', ic + ' ' + tx);
        if (act === 'report') { tip.type = 'button'; tip.setAttribute('data-report', ''); }
        li.appendChild(tip);
      }
      ul.appendChild(li);
    }
    card.appendChild(ul);
    if (list.length > shown) card.appendChild(el('p', 'muted small', '+ ' + (list.length - shown) + ' more'));
    card.hidden = false;
  }
  async function connect () {
    try { granted = !!(await Cal.request()).granted; } catch (e) { granted = false; }
    if (granted) { C.S.calOn = true; C.saveSettings(); cache = null; render(); renderSettings(); }
    else card.appendChild(el('p', 'muted small', 'No permission. You can allow Calendar for CGM Hub in your phone’s Settings → Apps.'));
  }

  // Settings switch
  function renderSettings () {
    if (!Cal) return;
    const slot = $('cal-slot'); if (!slot) return;
    let box = $('cal-set');
    if (!box) {
      box = el('details', 'set-sec'); box.id = 'cal-set'; box.open = true;
      const sm = el('summary', 'set-sec-h'); sm.appendChild(el('span', 'set-ic', '📅')); sm.appendChild(el('h2', null, 'Calendar')); sm.appendChild(el('span', 'set-chev'));
      box.appendChild(sm); box.appendChild(el('div', 'set-sec-b')); slot.appendChild(box);
    }
    const inner = box.querySelector('.set-sec-b');
    inner.textContent = '';
    inner.appendChild(el('p', 'muted small', 'Show today’s events on Home with tips to prepare. Read-only; nothing leaves your phone.'));
    const lab = el('label', 'check');
    const cb = el('input'); cb.type = 'checkbox'; cb.checked = !!C.S.calOn && !!granted;
    cb.addEventListener('change', async () => { if (cb.checked) { await connect(); cb.checked = !!granted; } else { C.S.calOn = false; C.saveSettings(); card.hidden = true; } });
    lab.appendChild(cb); lab.appendChild(el('span', null, 'Show my calendar on Home'));
    inner.appendChild(lab);
  }

  C.hooks.render.push(() => { if (!$('view-home').hidden) render(); });
  C.hooks.view.push((v) => { if (v === 'home') render(); if (v === 'settings') renderSettings(); });
  window.CGMHubCal = { tipsFor, render, norm };
})();
