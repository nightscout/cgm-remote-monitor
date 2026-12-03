/* CGM Hub: Settings as a short menu (Connections, Insulin & BG, Nutrition, Insights, Quests, Widgets)
 * that opens one page at a time. Each page has collapsible sections. The fields themselves are the
 * same ones the rest of the app already reads and saves. */
(function () {
  'use strict';
  const C = window.CGMHubCore;
  if (!C) return;
  const { $ } = C;
  const view = $('view-settings');
  if (!view) return;
  let pending = null;

  function show (page, anchor) {
    const menu = $('set-menu');
    const title = view.querySelector('.set-title');
    view.querySelectorAll('.set-page').forEach((p) => { p.hidden = p.dataset.page !== page; });
    menu.hidden = !!page; title.hidden = !!page;
    view.dataset.page = page || '';
    if (anchor) {
      const a = document.getElementById(anchor);
      if (a) { const d = a.closest('details.set-sec'); if (d) d.open = true; setTimeout(() => a.scrollIntoView({ block: 'start' }), 50); return; }
    }
    window.scrollTo(0, 0);
  }
  // open Settings straight at a page (and optionally an element on it)
  function open (page, anchor) { pending = [page, anchor]; C.go('settings'); show(page, anchor); }

  view.addEventListener('click', (e) => {
    const row = e.target.closest('[data-setpage]');
    if (row) { show(row.dataset.setpage); return; }
    if (e.target.closest('.set-back')) show(null);
  });
  C.hooks.view.push((v) => {
    if (v !== 'settings') return;
    if (pending) { pending = null; return; }
    // first run: go straight to Connections
    show(!C.S.url && !C.S.demo ? 'connections' : null);
  });
  // Android back button / Escape goes back to the menu first
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !view.hidden && view.dataset.page) show(null); });
  // which app am I running? (so "does Save as PDF work here?" has an answer)
  const foot = view.querySelector('.foot');
  if (foot) {
    const cap = window.Capacitor; const native = cap && cap.isNativePlatform && cap.isNativePlatform();
    const avail = (n) => !!(native && cap.isPluginAvailable && cap.isPluginAvailable(n));
    const info = native ? '📱 Android app · ' + ['Print', 'Calendar', 'Timer', 'HealthConnect'].map((n) => n.replace('HealthConnect', 'Health') + (avail(n) ? ' ✓' : ' ✗')).join(' · ') + (avail('Print') && avail('Calendar') ? '' : ' · ✗ = install the newest app') : '🌐 Web version';
    foot.parentNode.insertBefore(Object.assign(document.createElement('p'), { className: 'foot muted small', textContent: info }), foot.nextSibling);
  }
  window.CGMHubSettings = { open, show };
})();
