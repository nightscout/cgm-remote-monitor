/* CGM Hub: log times that stay "now". A time box that was filled with "now" keeps moving with the clock
 * (and is refreshed right before Save), so a sheet opened a while ago, or an app left open in the background,
 * never saves an old time. Once you (or the app, e.g. "Did you eat?") set another time, it is left alone,
 * with a "↺ Now" link to go back. Also keeps the box you're typing in visible above the keyboard. */
(function () {
  'use strict';
  const C = window.CGMHubCore;
  if (!C) return;
  const sheet = document.getElementById('log-sheet');
  if (!sheet) return;
  const inputs = () => [...document.querySelectorAll('#log-sheet input[type=datetime-local], #view-log input[type=datetime-local]')];
  const nowVal = () => C.toLocalInput(new Date());
  const near = (v) => { const ms = Date.parse(v); return v && isFinite(ms) && Math.abs(ms - Date.now()) <= 2 * 60e3; };

  function sync () {
    for (const i of inputs()) {
      if (i.dataset.auto === '1' && i.value !== i.dataset.autoVal) i.dataset.auto = near(i.value) ? '1' : '0'; // someone else set it
      if (i.dataset.auto !== '0' && (!i.value || i.dataset.auto === '1' || near(i.value))) {
        const v = nowVal();
        if (i.value !== v) { i.value = v; i.dispatchEvent(new Event('change')); }
        i.dataset.auto = '1'; i.dataset.autoVal = v;
      }
      decorate(i);
    }
  }
  // "↺ Now" next to a time that isn't now
  function decorate (i) {
    let b = i.parentNode.querySelector('.now-btn');
    if (!b) {
      b = document.createElement('button'); b.type = 'button'; b.className = 'link now-btn'; b.textContent = '↺ Now';
      b.addEventListener('click', () => { i.dataset.auto = '1'; i.dataset.autoVal = i.value; sync(); });
      i.insertAdjacentElement('afterend', b);
    }
    const hide = i.dataset.auto === '1';
    if (b.hidden !== hide) b.hidden = hide;
  }
  document.addEventListener('input', (e) => { const i = e.target; if (i.matches && i.matches('input[type=datetime-local]')) { i.dataset.auto = near(i.value) ? '1' : '0'; i.dataset.autoVal = i.value; decorate(i); } }, true);
  document.addEventListener('change', (e) => { const i = e.target; if (e.isTrusted && i.matches && i.matches('input[type=datetime-local]')) { i.dataset.auto = near(i.value) ? '1' : '0'; i.dataset.autoVal = i.value; decorate(i); } }, true);
  // refresh right before any Save in the sheet (capture runs before the button's own handler)
  document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('#log-sheet button, #view-log button')) sync(); }, true);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
  setInterval(sync, 20 * 1000);
  // closing the sheet forgets a hand-picked time, so the next log starts at "now" again
  new MutationObserver((list) => {
    if (list.every((m) => m.target.classList && m.target.classList.contains('now-btn'))) return; // our own button
    if (sheet.hidden) for (const i of inputs()) if (i.closest('#log-sheet')) { i.dataset.auto = '1'; i.dataset.autoVal = i.value; }
    sync();
  }).observe(sheet, { attributes: true, subtree: true, attributeFilter: ['hidden'] });
  sync();

  // keep the focused box in view when the keyboard opens: the sticky sheet header was covering it.
  // Android finishes resizing for the keyboard late, so re-check on every viewport resize too.
  function unhide (t) {
    if (!t || !t.isConnected || document.activeElement !== t) return;
    const card = t.closest('.sheet-card'); if (!card) return;
    const head = card.querySelector('.sheet-head');
    const cr = card.getBoundingClientRect(), r = t.getBoundingClientRect();
    const vv = window.visualViewport; const vb = vv ? vv.offsetTop + vv.height : window.innerHeight;
    const top = Math.max(cr.top, head ? head.getBoundingClientRect().bottom : cr.top) + 8;
    const bottom = Math.min(cr.bottom, vb) - 8;
    if (r.top < top) card.scrollTop -= top - r.top;
    else if (r.bottom > bottom) card.scrollTop += Math.min(r.bottom - bottom, r.top - top);
  }
  let focused = null, typing = null;
  document.addEventListener('focusin', (e) => {
    const t = e.target;
    if (!t.matches || !t.matches('input, textarea')) return;
    if (t.matches('input[type=checkbox], input[type=radio], input[type=range], input[type=color], input[type=file], input[type=button], input[type=submit]')) return;
    typing = t;
    document.body.classList.add('typing'); // any text box, in a sheet or in Settings: the tab bar steps aside while you type
    if (!t.closest('.sheet-card')) return;
    focused = t;
    for (const ms of [50, 350, 700]) setTimeout(() => unhide(t), ms);
  });
  document.addEventListener('focusout', () => { focused = null; typing = null; setTimeout(() => { if (!typing) document.body.classList.remove('typing'); }, 150); });
  const onResize = () => { if (focused) setTimeout(() => unhide(focused), 60); };
  if (window.visualViewport) window.visualViewport.addEventListener('resize', onResize);
  window.addEventListener('resize', onResize);

  window.CGMHubWhen = { sync };
})();
