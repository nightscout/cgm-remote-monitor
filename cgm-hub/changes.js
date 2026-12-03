/* CGM Hub: settings history. Every change to the carb ratio, correction factor (ISF), target,
 * insulin duration or long-acting dose is logged to Nightscout automatically (as a hidden
 * "CGMHub Settings Change" treatment), and you can add past changes by hand
 * ("I changed my ISF around the 20th"). Explore uses these to compare before vs after. */
(function () {
  'use strict';
  const C = window.CGMHubCore;
  if (!C) return;
  const { $, el, MIN, DAY } = C;
  const TYPE = 'CGMHub Settings Change';
  const r1 = (v) => Math.round(Number(v) * 10) / 10;
  const KINDS = {
    ratio: ['🍞', 'Carb ratio (ICR)', (v) => '1:' + r1(v)],
    isf: ['💧', 'Correction factor (ISF)', (v) => r1(v) + ' ' + C.unitLabel() + '/u'],
    target: ['🎯', 'Target', (v) => r1(v) + ' ' + C.unitLabel()],
    dia: ['⏳', 'Insulin duration', (v) => r1(v) + ' h'],
    basal: ['🌙', 'Long-acting dose', (v) => r1(v) + ' u'],
    other: ['⚙️', 'Other setting', (v) => String(v)],
  };

  function sched (kind) {
    const S = C.S;
    if (S.sched && Array.isArray(S.sched[kind]) && S.sched[kind].length) return S.sched[kind].map((x) => ({ t: x.t, v: Number(x.v) }));
    return S[kind] != null && S[kind] !== '' ? [{ t: '00:00', v: Number(S[kind]) }] : [];
  }
  function describe (kind, val) {
    const f = KINDS[kind][2];
    if (Array.isArray(val)) {
      if (!val.length) return 'not set';
      if (val.length === 1) return f(val[0].v) + ' all day';
      return val.map((x) => x.t + ' ' + f(x.v)).join(' · ');
    }
    return val === '' || val == null ? 'not set' : f(val);
  }
  function snapshot () {
    return { units: C.S.units, ratio: sched('ratio'), isf: sched('isf'), target: sched('target'), dia: C.S.dia ?? '', basal: C.S.basalUnits ?? '' };
  }

  // ---------- automatic logging: compare with the last saved snapshot ----------
  let checking = false;
  async function check () {
    if (checking || C.S.demo || !C.S.url || !C.S.token) return;
    const cur = snapshot(), prev = C.S.changeSnap;
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if (!prev || prev.units !== cur.units) { C.S.changeSnap = cur; C.saveSettings(); return; } // first run, or mmol ↔ mg/dL
    const diffs = Object.keys(KINDS).filter((k) => k !== 'other' && !same(prev[k], cur[k]));
    if (!diffs.length) return;
    checking = true;
    const note = C.S.changeNote || ''; // e.g. "Meal tuner experiment"
    try {
      for (const k of diffs) {
        await C.apiPostTreatment({ eventType: TYPE, created_at: new Date().toISOString(), enteredBy: 'CGM Hub', what: k, from: describe(k, prev[k]), to: describe(k, cur[k]), fromVal: prev[k], toVal: cur[k], auto: true, notes: KINDS[k][1] + ': ' + describe(k, prev[k]) + ' → ' + describe(k, cur[k]) + (note ? ' (' + note + ')' : '') });
      }
      C.S.changeSnap = cur; delete C.S.changeNote; C.saveSettings();
      cache = null; render();
    } catch (e) { /* offline: try again next time */ } finally { checking = false; }
  }

  // ---------- reading the history ----------
  let cache = null;
  async function list (force) {
    if (C.S.demo || !C.S.url || !C.S.token) return [];
    if (cache && !force && Date.now() - cache.at < 5 * MIN) return cache.list;
    const raw = await C.apiGet('/api/v1/treatments.json', { 'find[eventType]': TYPE, count: '300' });
    const out = raw.map((d) => ({ _id: d._id, t: Date.parse(d.created_at), what: KINDS[d.what] ? d.what : 'other', from: d.from || '', to: d.to || '', notes: d.notes || '', note: d.note || '', auto: !!d.auto, raw: d }))
      .filter((x) => isFinite(x.t)).sort((a, b) => b.t - a.t);
    cache = { at: Date.now(), list: out };
    return out;
  }

  // ---------- Settings: the history card ----------
  async function render () {
    const box = $('chg-list');
    if (!box) return;
    let items = [];
    try { items = await list(); } catch (e) { box.textContent = ''; box.appendChild(el('p', 'muted small', 'Couldn’t load the history (offline?).')); return; }
    box.textContent = '';
    if (!items.length) { box.appendChild(el('p', 'muted small', 'No changes yet. Changes you save above are logged here automatically, or add an older one below.')); return; }
    const ul = el('ul', 'chg-ul');
    for (const x of items.slice(0, 40)) {
      const li = el('li');
      li.appendChild(el('span', 'chg-ic', KINDS[x.what][0]));
      const mid = el('div', 'grow');
      mid.appendChild(el('div', 'b', KINDS[x.what][1]));
      mid.appendChild(el('div', 'small', (x.from || '?') + ' → ' + (x.to || '?')));
      mid.appendChild(el('div', 'muted small', new Date(x.t).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) + (x.auto ? ' · saved in CGM Hub' : ' · added by you') + (x.note ? ' · ' + x.note : '')));
      li.appendChild(mid);
      const del = el('button', 'link small', 'Delete'); del.type = 'button';
      del.addEventListener('click', async () => {
        if (del.dataset.armed !== '1') { del.dataset.armed = '1'; del.textContent = 'Tap again'; setTimeout(() => { del.dataset.armed = ''; del.textContent = 'Delete'; }, 3000); return; }
        try { await C.apiDeleteTreatment(x._id); cache = null; render(); } catch (e) { del.textContent = 'Couldn’t delete'; }
      });
      li.appendChild(del);
      ul.appendChild(li);
    }
    box.appendChild(ul);
  }
  function wireForm () {
    const form = $('chg-form');
    if (!form) return;
    $('chg-when').value = C.toLocalInput(new Date()).slice(0, 10);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const what = $('chg-what').value, from = $('chg-from').value.trim(), to = $('chg-to').value.trim(), note = $('chg-note').value.trim();
      const day = $('chg-when').value;
      const msg = $('chg-msg');
      if (!day || !to) { C.showMsg('chg-msg', 'Add at least the date and the new value.', 'warn'); return; }
      const t = new Date(day + 'T12:00'); // the day is what matters; noon keeps it on that date in any time zone
      try {
        await C.apiPostTreatment({ eventType: TYPE, created_at: t.toISOString(), enteredBy: 'CGM Hub', what, from, to, note, auto: false, notes: KINDS[what][1] + ': ' + (from || '?') + ' → ' + to + (note ? ' (' + note + ')' : '') });
        C.showMsg('chg-msg', '✅ Added.', 'ok');
        $('chg-from').value = ''; $('chg-to').value = ''; $('chg-note').value = '';
        cache = null; render();
      } catch (err) { C.showMsg('chg-msg', err.message, 'danger'); }
      if (msg) msg.hidden = false;
    });
  }

  wireForm();
  C.hooks.render.push(() => { check(); });
  C.hooks.view.push((v) => { if (v === 'settings') render(); check(); });
  document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('#set-save, .exp-btn, .tune-btns button, #basal-save')) setTimeout(check, 800); }, true);

  window.CGMHubChanges = { list, check, KINDS, describe };
})();
