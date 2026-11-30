/* CGM Hub: "bolus now, eat later". In the Food sheet you pick when you'll eat (now, or in 10/15/20/30 min).
 * Later: the insulin is logged now and the food at the time you'll eat, and a countdown starts in the
 * phone's Clock app (or in CGM Hub on the web). Eating now stays the default, which is safest when trending low. */
(function () {
  'use strict';
  const C = window.CGMHubCore;
  if (!C) return;
  const { $, el, MIN } = C;
  const KEY = 'cgmhub.eatAt';
  const CHOICES = [0, 10, 15, 20, 30];
  const cap = window.Capacitor;
  const Timer = cap && cap.isNativePlatform && cap.isNativePlatform() && cap.Plugins ? cap.Plugins.Timer : null;
  let sel = 0, pending = null;

  // ---------- the chips under the dose ----------
  const save = $('log-save');
  if (!save) return;
  const box = el('div', 'eat-when');
  box.id = 'eat-when';
  save.parentNode.insertBefore(box, save);

  function latest () { const e = C.entries; return e && e.length ? e[0] : null; } // newest first
  function render () {
    box.textContent = '';
    const head = el('div', 'eat-head', '🍽️ When will you eat?');
    box.appendChild(head);
    const chips = el('div', 'chips eat-chips');
    chips.setAttribute('role', 'radiogroup');
    for (const m of CHOICES) {
      const c = el('button', 'chip' + (sel === m ? ' on' : ''), m ? 'in ' + m + ' min' : 'Now'); c.type = 'button';
      c.setAttribute('role', 'radio'); c.setAttribute('aria-checked', String(sel === m));
      c.addEventListener('click', () => { sel = m; render(); });
      chips.appendChild(c);
    }
    box.appendChild(chips);
    if (sel) {
      const when = $('log-time').value ? new Date($('log-time').value) : new Date();
      const eat = new Date(when.getTime() + sel * MIN);
      box.appendChild(el('p', 'muted small eat-info', `💉 Insulin is logged now, 🍽️ food at ${C.clockTime(eat)}. ⏲️ A ${sel}-minute timer starts ${Timer ? 'in your Clock app' : 'in CGM Hub'} when you save.`));
      const e = latest();
      if (e && Date.now() - e.t < 15 * MIN) {
        const falling = /down/i.test(e.dir || '');
        if (e.mg < C.toMg(C.S.low) + 25 || (falling && e.mg < C.toMg(C.S.high))) {
          box.appendChild(el('p', 'notice warn small', `⚠️ You’re ${C.fmtBG(e.mg)} ${C.ARROWS && C.ARROWS[e.dir] ? C.ARROWS[e.dir] : ''}. Waiting to eat could take you low. Eating now is the safer pick.`));
        }
      }
    }
    save.textContent = sel ? 'Save · eat at ' + C.clockTime(new Date(($('log-time').value ? new Date($('log-time').value) : new Date()).getTime() + sel * MIN)) : 'Save meal';
  }
  $('log-time').addEventListener('change', render);
  render();
  // each time the Food sheet opens: "Now", unless a "bolus earlier" experiment is running for this meal (and you're not low)
  const panel = document.querySelector('[data-logpanel=food]');
  let wasHidden = panel ? panel.hidden : true;
  if (panel) new MutationObserver(() => {
    if (wasHidden && !panel.hidden) {
      const T = window.CGMHubTune;
      const want = T ? T.preBolusFor(new Date()) : 0;
      const e = latest();
      const lowish = e && Date.now() - e.t < 15 * MIN && (e.mg < C.toMg(C.S.low) + 25 || /down/i.test(e.dir || ''));
      sel = want && !lowish ? want : 0;
      if (sel && !CHOICES.includes(sel)) sel = 15;
      render();
      if (want) box.appendChild(el('p', 'muted small', lowish ? '🧪 Your experiment says bolus early, but you’re low or dropping, so “Now” is picked.' : '🧪 Picked for your “bolus earlier” experiment. Tap Now to eat right away.'));
    }
    wasHidden = panel.hidden;
  }).observe(panel, { attributes: true, attributeFilter: ['hidden'] });

  // ---------- saving: app.js splits the log when _preBolusMin is set ----------
  C.hooks.beforeLogSave.push((t) => {
    pending = null;
    if (!sel || t._block || !(t.insulin > 0) || !(t.carbs > 0)) return;
    t._preBolusMin = sel;
    pending = { min: sel, eatAt: Date.parse(t.created_at) + sel * MIN };
  });
  C.hooks.logSaved.push(() => {
    if (pending) { startTimer(pending); pending = null; }
    sel = 0; render();
  });

  // ---------- the countdown ----------
  function toast (text) { const t = el('div', 'toast', text); const box2 = $('toasts'); if (!box2) return; box2.appendChild(t); setTimeout(() => t.remove(), 4000); }
  async function startTimer (p) {
    try { localStorage.setItem(KEY, String(p.eatAt)); } catch (e) { /* ignore */ }
    const secs = Math.round((p.eatAt - Date.now()) / 1000);
    let native = false;
    if (Timer && secs > 30) {
      try { await Timer.start({ seconds: secs, label: '🍽️ Time to eat (CGM Hub)' }); native = true; } catch (e) { /* fall back to the in-app countdown */ }
    }
    toast(native ? '⏲️ Timer set in your Clock app: eat at ' + C.clockTime(new Date(p.eatAt)) : '⏲️ Eat at ' + C.clockTime(new Date(p.eatAt)) + '. Keep CGM Hub open for the reminder.');
    if (!native && 'Notification' in window && Notification.permission === 'default') { try { Notification.requestPermission(); } catch (e) { /* ignore */ } }
    if (!native) webAlarm(p.eatAt);
    renderCard();
  }
  let alarm = null;
  function webAlarm (at) {
    clearTimeout(alarm);
    alarm = setTimeout(() => {
      toast('🍽️ Time to eat!');
      try { if (navigator.vibrate) navigator.vibrate([300, 150, 300]); } catch (e) { /* ignore */ }
      try { if ('Notification' in window && Notification.permission === 'granted') new Notification('🍽️ Time to eat', { body: 'Your pre-bolus wait is up.' }); } catch (e) { /* ignore */ }
      renderCard();
    }, Math.max(0, at - Date.now()));
  }

  // Home: "🍽️ Eat in 12 min"
  const card = el('div', 'card eat-soon');
  card.hidden = true;
  function renderCard () {
    let at = 0;
    try { at = Number(localStorage.getItem(KEY)) || 0; } catch (e) { /* ignore */ }
    if (!card.parentNode) { const a = $('brief-open'); if (a) a.parentNode.insertBefore(card, a); }
    const left = at - Date.now();
    if (!at || left < -10 * MIN) { card.hidden = true; return; }
    card.hidden = false;
    card.textContent = '';
    const txt = left > 0 ? `🍽️ Eat in ${Math.max(1, Math.ceil(left / MIN))} min` : '🍽️ Time to eat!';
    card.appendChild(el('b', null, txt));
    card.appendChild(el('span', 'muted small', ' · ' + C.clockTime(new Date(at))));
    const x = el('button', 'link', 'Done'); x.type = 'button';
    x.addEventListener('click', () => { try { localStorage.removeItem(KEY); } catch (e) { /* ignore */ } card.hidden = true; });
    card.appendChild(x);
  }
  setInterval(renderCard, 30 * 1000);
  C.hooks.render.push(renderCard);
  renderCard();
  try { const at = Number(localStorage.getItem(KEY)) || 0; if (at > Date.now() && !Timer) webAlarm(at); } catch (e) { /* ignore */ }

  window.CGMHubPreBolus = { get choice () { return sel; }, set (m) { sel = m; render(); } };
})();
