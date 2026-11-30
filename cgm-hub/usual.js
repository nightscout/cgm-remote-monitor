/* CGM Hub: "The usual". Meals you eat a lot (and your favourites), with what you took last time
 * and what your glucose did after, so a repeat meal is one tap and a little less guesswork. */
(function () {
  'use strict';
  const C = window.CGMHubCore;
  if (!C) return;
  const { $, el, MIN, HOUR, DAY } = C;
  const SHOW = 6;

  let cache = { at: 0, list: [] };
  async function meals () {
    if (C.S.demo) return C.treatments.filter((t) => t.carbs > 0);
    if (Date.now() - cache.at < 10 * MIN) return cache.list;
    const raw = await C.apiGet('/api/v1/treatments.json', { 'find[carbs][$gt]': '0', 'find[created_at][$gte]': new Date(Date.now() - 60 * DAY).toISOString(), count: '1500' });
    cache = { at: Date.now(), list: C.normTreatments(raw).filter((t) => t.carbs > 0) };
    return cache.list;
  }
  // insulin for a meal: on the log itself, or (pre-bolus) on the dose logged just before
  const unitsOf = (t) => t.insulin || (t.raw && Number(t.raw.bolusUnits)) || 0;
  const keyOf = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

  // what glucose did in the 3 hours after a meal (needs readings in memory: about the last 14 days)
  function outcome (t) {
    if (Date.now() - t.t < 3 * HOUR) return null;
    const ents = C.entries.filter((e) => e.t >= t.t - 10 * MIN && e.t <= t.t + 4 * HOUR);
    const in3 = ents.filter((e) => e.t >= t.t && e.t <= t.t + 3 * HOUR);
    if (in3.length < 12) return null;
    const near = (when) => ents.reduce((a, e) => (!a || Math.abs(e.t - when) < Math.abs(a.t - when) ? e : a), null);
    const L = C.toMg(C.S.low), H = C.toMg(C.S.high);
    const peak = Math.max(...in3.map((e) => e.mg));
    const end = near(t.t + 3 * HOUR);
    const low = ents.some((e) => e.t >= t.t && e.mg < L);
    return { start: near(t.t).mg, peak, end: end.mg, verdict: low ? 'low' : peak > H ? 'high' : 'ok' };
  }

  async function render () {
    const box = $('usual-list');
    if (!box) return;
    hideLast();
    let list = [];
    try { list = await meals(); } catch (e) { list = []; }
    const F = window.CGMHubFeatures;
    const favs = F && F.favs ? F.favs() : [];
    const groups = new Map();
    for (const t of list) {
      const k = keyOf(t.notes);
      if (!k || /^(low treat|carb correction|carbs)$/.test(k)) continue;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(t);
    }
    const rows = [];
    for (const f of favs) rows.push({ name: f.name, fav: f, occ: (groups.get(keyOf(f.name)) || []) });
    for (const [k, occ] of groups) if (occ.length >= 2 && !favs.some((f) => keyOf(f.name) === k)) rows.push({ name: occ[0].notes, occ });
    rows.forEach((r) => { r.occ.sort((a, b) => b.t - a.t); r.score = r.occ.length * 10 + (r.occ[0] ? Math.max(0, 10 - (Date.now() - r.occ[0].t) / DAY / 3) : 0) + (r.fav ? 5 : 0); });
    rows.sort((a, b) => b.score - a.score);
    box.textContent = '';
    if (!rows.length) { box.appendChild(el('p', 'muted small qa-empty', 'Meals you log a couple of times show up here, with what you took last time and how it went.')); return; }
    for (const r of rows.slice(0, SHOW)) box.appendChild(rowFor(r));
  }

  // one compact row: "Last: 38 g · 5 u" and one coloured line about how it tends to go
  function rowFor (r) {
    const last = r.occ[0];
    let meta = r.fav ? '⭐ ' : '';
    let meta2 = '', cls = '';
    if (last) {
      meta += 'Last: ' + Math.round(last.carbs) + ' g · ' + (unitsOf(last) ? Math.round(unitsOf(last) * 10) / 10 + ' u' : 'no insulin');
      const outs = r.occ.slice(0, 5).map(outcome).filter(Boolean);
      const o = outcome(last);
      if (outs.length >= 2) {
        const good = outs.filter((x) => x.verdict === 'ok').length, high = outs.filter((x) => x.verdict === 'high').length, low = outs.filter((x) => x.verdict === 'low').length;
        // neutral wording: information, not a grade
        if (low >= 2) { meta2 = '📉 often dips low after'; cls = 'low'; } else if (good >= outs.length / 2) { meta2 = '✅ in range ' + good + ' of ' + outs.length + ' times'; cls = 'ok'; } else if (high >= 2) { meta2 = '📈 usually runs a bit high'; cls = 'high'; }
      }
      if (!meta2 && o) { meta2 = o.verdict === 'ok' ? '✅ stayed in range last time' : o.verdict === 'high' ? '📈 peaked ' + C.fmtBG(o.peak) + ' last time' : '📉 went low last time'; cls = o.verdict; }
    } else meta += 'Saved meal · ' + Math.round(r.fav.carbs) + ' g';
    const F = window.CGMHubFeatures;
    return F.qaRow({
      name: r.name, meta, meta2, meta2Cls: cls,
      onAdd: () => {
        if (r.fav && F.useFav) F.useFav(r.fav);
        else { $('log-carbs').value = Math.round(last.carbs); $('log-note').value = last.notes; $('log-carbs').dispatchEvent(new Event('input')); }
        showLast(last);
        $('log-carbs').scrollIntoView({ block: 'center', behavior: 'smooth' });
      },
    });
  }

  // under the dose: "Last time you took 5 u → peaked 14.6", with a button to use the same dose
  function hideLast () { const b = $('dose-last'); if (b) { b.hidden = true; b.textContent = ''; } }
  function showLast (last) {
    const b = $('dose-last');
    hideLast();
    if (!b || !last || !unitsOf(last)) return;
    const u = Math.round(unitsOf(last) * 10) / 10;
    const o = outcome(last);
    const txt = '🔁 Last time: ' + u + ' u for ' + Math.round(last.carbs) + ' g' + (o ? (o.verdict === 'ok' ? ' → stayed in range' : o.verdict === 'high' ? ' → peaked ' + C.fmtBG(o.peak) : ' → went low') : '');
    b.appendChild(el('span', null, txt));
    const same = el('button', 'link', 'Use ' + u + ' u'); same.type = 'button';
    same.addEventListener('click', () => { const i = $('log-insulin'); i.value = u; i.dispatchEvent(new Event('input')); });
    b.appendChild(same);
    b.hidden = false;
  }

  C.hooks.logSaved.push(() => { cache.at = 0; hideLast(); });
  window.CGMHubUsual = { render, outcome };
})();
