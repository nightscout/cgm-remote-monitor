/* CGM Hub: settings history. Every change to the carb ratio, correction factor (ISF), target,
 * insulin duration or long-acting dose is logged to Nightscout automatically (as a hidden
 * "CGMHub Settings Change" treatment), and you can add past changes by hand
 * ("I changed my ISF around the 20th"). Explore uses these to compare before vs after. */
(function () {
  'use strict';
  const C = window.CGMHubCore;
  if (!C) return;
  const { $, el, MIN, HOUR, DAY } = C;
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

  // the Why-it-happens summary of the last 14 days, saved with a change (never blocks saving the change)
  async function evidencePacket () {
    try { return window.CGMHubWhy ? await window.CGMHubWhy.packet() : null; } catch (e) { return null; }
  }

  // ---------- automatic logging: compare with the last saved snapshot ----------
  let checking = false;
  async function check () {
    if (checking || C.S.demo || !C.S.url || !C.S.token) return;
    const cur = snapshot(), prev = C.S.changeSnap;
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if (!prev || prev.units !== cur.units) { C.S.changeSnap = cur; C.saveSettings(); return; } // first run, or mmol ↔ mg/dL
    let diffs = Object.keys(KINDS).filter((k) => k !== 'other' && !same(prev[k], cur[k]));
    if (!diffs.length) return;
    checking = true;
    // the app and the web version each keep their own snapshot: don't log a change the other one already logged
    try { const hist = await list(true); diffs = diffs.filter((k) => { const last = hist.find((x) => x.what === k); return !(last && valKey(last.raw.toVal, last.to) === valKey(cur[k], describe(k, cur[k]))); }); } catch (e) { /* offline: fall through */ }
    if (!diffs.length) { C.S.changeSnap = cur; C.saveSettings(); checking = false; return; }
    const note = C.S.changeNote || ''; // e.g. "Meal tuner experiment"
    const evidence = await evidencePacket(); // what the last 14 days looked like when this was changed
    try {
      for (const k of diffs) {
        const rec = { eventType: TYPE, created_at: new Date().toISOString(), enteredBy: 'CGM Hub', what: k, from: describe(k, prev[k]), to: describe(k, cur[k]), fromVal: prev[k], toVal: cur[k], auto: true, notes: KINDS[k][1] + ': ' + describe(k, prev[k]) + ' → ' + describe(k, cur[k]) + (note ? ' (' + note + ')' : '') };
        if (evidence) rec.evidence = evidence;
        await C.apiPostTreatment(rec);
      }
      C.S.changeSnap = cur; delete C.S.changeNote; C.saveSettings();
      cache = null; render();
    } catch (e) { /* offline: try again next time */ } finally { checking = false; }
  }

  // what a setting was changed TO, comparable between the form (window text) and the automatic log (full schedule)
  function valKey (val, txt) {
    if (Array.isArray(val)) return JSON.stringify(val.map((x) => [x.t, Math.round(Number(x.v) * 100) / 100]));
    if (val != null && val !== '' && isFinite(Number(val))) return String(Math.round(Number(val) * 100) / 100);
    return String(txt || '');
  }
  // ---------- reading the history ----------
  let cache = null;
  async function list (force) {
    if (C.S.demo || !C.S.url || !C.S.token) return [];
    if (cache && !force && Date.now() - cache.at < 5 * MIN) return cache.list;
    const raw = await C.apiGet('/api/v1/treatments.json', { 'find[eventType]': TYPE, count: '300' });
    const out = raw.map((d) => ({ _id: d._id, t: Date.parse(d.created_at), what: KINDS[d.what] ? d.what : 'other', from: d.from || '', to: d.to || '', notes: d.notes || '', note: d.note || '', reasons: Array.isArray(d.reasons) ? d.reasons : [], win: d.window || '', checkAt: Number(d.checkAt) || 0, auto: !!d.auto, raw: d }))
      .filter((x) => isFinite(x.t)).sort((a, b) => a.t - b.t);
    // drop automatic duplicates (same setting, same new value as the change before it: logged twice by two devices)
    const lastTo = {};
    const clean = out.filter((x) => { const k = valKey(x.raw.toVal, x.to); const dup = x.auto && x.what !== 'other' && lastTo[x.what] === k; if (!dup) lastTo[x.what] = k; return !dup; }).reverse();
    cache = { at: Date.now(), list: clean };
    return clean;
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
      mid.appendChild(el('div', 'small', (x.from || '?') + ' → ' + (x.to || '?') + (x.win && x.win !== 'all day' ? ' · ' + x.win : '')));
      if (x.reasons.length) mid.appendChild(el('div', 'small', x.reasons.join(' · ')));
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

  // ---------- Log → ⚙️ Setting change ----------
  const sc = { what: 'ratio', win: 'all', why: [], check: 3 };
  const WIN = { all: null, '06-11': [6, 11], '11-16': [11, 16], '16-22': [16, 22], '00-06': [0, 6] };
  const hm = (h) => String(h).padStart(2, '0') + ':00';
  function winRange () {
    if (sc.win === 'custom') { const a = $('sc-a').value, b = $('sc-b').value; return a && b && a < b ? [a, b] : null; }
    const w = WIN[sc.win]; return w ? [hm(w[0]), w[1] >= 24 ? null : hm(w[1])] : null;
  }
  const schedKind = () => ['ratio', 'isf', 'target'].includes(sc.what);
  function curValue () {
    if (sc.what === 'basal') return C.S.basalUnits ?? '';
    if (sc.what === 'dia') return C.S.dia ?? '';
    if (!schedKind()) return '';
    const list = sched(sc.what); const r = winRange();
    if (!list.length) return '';
    const at = r ? r[0] : '00:00';
    let v = list[0].v; for (const x of list) if (x.t <= at) v = x.v;
    return String(Math.round(Number(v) * 10) / 10);
  }
  function setWindow (list, range, v) {
    // range null = all day
    if (!range) return [{ t: '00:00', v }];
    const [A, B] = range;
    const valAt = (t) => { let x = list.length ? list[0].v : v; for (const y of list) if (y.t <= t) x = y.v; return x; };
    const out = list.filter((x) => x.t < A || (B && x.t >= B));
    out.push({ t: A, v });
    if (B && !list.some((x) => x.t === B)) out.push({ t: B, v: valAt(B) });
    out.sort((a, b) => a.t.localeCompare(b.t));
    if (!out.length || out[0].t !== '00:00') out.unshift({ t: '00:00', v: valAt('00:00') });
    return out.filter((x, i, arr) => i === 0 || Number(x.v) !== Number(arr[i - 1].v));
  }
  let evTimer = null;
  function winText () { const r = winRange(); return r ? r[0] + '–' + (r[1] || '24:00') : 'all day'; }
  function paint () {
    const set = (id, v) => document.querySelectorAll('#' + id + ' .chip').forEach((c) => { const on = c.dataset.v === String(v); c.classList.toggle('on', on); c.setAttribute('aria-checked', String(on)); });
    set('sc-what', sc.what); set('sc-win', sc.win); set('sc-check', sc.check);
    document.querySelectorAll('#sc-why .chip').forEach((c) => { const on = sc.why.includes(c.textContent); c.classList.toggle('on', on); c.setAttribute('aria-pressed', String(on)); });
    $('sc-when-wrap').hidden = !schedKind();
    $('sc-custom').hidden = sc.win !== 'custom';
    $('sc-apply-l').hidden = sc.what === 'other';
    if (window.CGMHubWhy && $('sc-evidence')) { clearTimeout(evTimer); evTimer = setTimeout(() => window.CGMHubWhy.renderEvidence($('sc-evidence'), schedKind() ? winText() : ''), 250); }
    const unit = { ratio: 'g per unit (1:__)', isf: C.unitLabel() + ' per unit', target: C.unitLabel(), basal: 'units', dia: 'hours', other: '' }[sc.what];
    $('sc-from-l').textContent = 'From' + (unit ? ' (' + unit + ')' : '');
    $('sc-to-l').textContent = 'To' + (unit ? ' (' + unit + ')' : '');
    $('sc-from').inputMode = $('sc-to').inputMode = sc.what === 'other' ? 'text' : 'decimal';
  }
  function openForm () {
    sc.what = 'ratio'; sc.win = 'all'; sc.why = []; sc.check = 3;
    $('sc-to').value = ''; $('sc-note').value = ''; $('sc-msg').hidden = true; $('sc-apply').checked = true;
    $('sc-time').value = C.toLocalInput(new Date());
    paint(); $('sc-from').value = curValue();
  }
  function wireLog () {
    if (!$('sc-save')) return;
    const pick = (id, key, conv) => document.querySelectorAll('#' + id + ' .chip').forEach((c) => c.addEventListener('click', () => { sc[key] = conv ? conv(c.dataset.v) : c.dataset.v; paint(); if (key !== 'check') $('sc-from').value = curValue(); }));
    pick('sc-what', 'what'); pick('sc-win', 'win'); pick('sc-check', 'check', Number);
    ['sc-a', 'sc-b'].forEach((id) => $(id).addEventListener('change', () => { $('sc-from').value = curValue(); }));
    document.querySelectorAll('#sc-why .chip').forEach((c) => c.addEventListener('click', () => { const t = c.textContent; sc.why = sc.why.includes(t) ? sc.why.filter((x) => x !== t) : sc.why.concat([t]); paint(); }));
    $('sc-save').addEventListener('click', async () => {
      const from = $('sc-from').value.trim(), to = $('sc-to').value.trim(), note = $('sc-note').value.trim();
      if (!to) { $('sc-to').focus(); C.showMsg('sc-msg', 'Add the new value.', 'warn'); return; }
      const num = Number(String(to).replace(/^1:/, ''));
      const numeric = sc.what !== 'other';
      if (numeric && !(num > 0)) { C.showMsg('sc-msg', 'The new value should be a number.', 'warn'); return; }
      if (sc.win === 'custom' && !winRange()) { C.showMsg('sc-msg', 'Pick a time window where “from” is before “to” (no crossing midnight).', 'warn'); return; }
      const when = $('sc-time').value ? new Date($('sc-time').value) : new Date();
      const r = schedKind() ? winRange() : null;
      const winTxt = schedKind() ? (r ? r[0] + '–' + (r[1] || '24:00') : 'all day') : '';
      const rec = { eventType: TYPE, created_at: when.toISOString(), enteredBy: 'CGM Hub', what: sc.what, from: sc.what === 'ratio' && Number(String(from).replace(/^1:/, '')) > 0 ? '1:' + Number(String(from).replace(/^1:/, '')) : (from || '?'), to: sc.what === 'ratio' ? '1:' + num : to, window: winTxt, reasons: sc.why.slice(), note, auto: false };
      // put it in the calculator (and keep the automatic logger from logging it twice)
      const apply = $('sc-apply').checked && numeric;
      if (apply) {
        if (schedKind()) { const before = sched(sc.what); const after = setWindow(before, r, num); rec.fromVal = before; rec.toVal = after; C.S.sched = Object.assign({}, C.S.sched || {}, { [sc.what]: after }); }
        else if (sc.what === 'basal') C.S.basalUnits = num;
        else if (sc.what === 'dia') C.S.dia = num;
        rec.applied = true;
      } else if (schedKind() && Number(String(from).replace(/^1:/, '')) > 0) {
        rec.fromVal = setWindow(sched(sc.what), r, Number(String(from).replace(/^1:/, ''))); rec.toVal = setWindow(sched(sc.what), r, num);
      }
      if (sc.check) rec.checkAt = when.getTime() + sc.check * DAY;
      if (Math.abs(Date.now() - when.getTime()) <= 6 * HOUR) { const ev = await evidencePacket(); if (ev) rec.evidence = ev; }
      rec.notes = KINDS[sc.what][1] + (winTxt && winTxt !== 'all day' ? ' (' + winTxt + ')' : '') + ': ' + rec.from + ' → ' + rec.to + (sc.why.length ? ' · ' + sc.why.join(', ') : '') + (note ? ' · ' + note : '');
      $('sc-save').disabled = true;
      try {
        await C.apiPostTreatment(rec);
        if (apply) { C.S.changeSnap = snapshot(); C.saveSettings(); }
        C.showMsg('sc-msg', '✅ Saved' + (apply ? ' and the calculator now uses ' + rec.to : '') + (sc.check ? '. I’ll remind you on Home in ' + sc.check + ' days to check if it helped.' : '.'), 'ok');
        cache = null; render(); renderCard();
        $('sc-to').value = ''; $('sc-note').value = ''; sc.why = []; paint(); $('sc-from').value = curValue();
      } catch (e) { C.showMsg('sc-msg', e.message, 'danger'); } finally { $('sc-save').disabled = false; }
    });
  }

  // ---------- Home: "did it help?" a few days after a change ----------
  const DONE_KEY = 'cgmhub.chgChecked';
  const doneIds = () => { try { return JSON.parse(localStorage.getItem(DONE_KEY)) || []; } catch (e) { return []; } };
  const card = el('div', 'card chg-check'); card.hidden = true;
  async function renderCard () {
    if (!card.parentNode) { const a = $('brief-open'); if (a) a.parentNode.insertBefore(card, a); else return; }
    let items = [];
    try { items = await list(); } catch (e) { card.hidden = true; return; }
    const done = doneIds();
    const due = items.find((x) => x.checkAt && x.checkAt <= Date.now() && Date.now() - x.checkAt < 21 * DAY && !done.includes(x._id));
    card.hidden = !due;
    if (!due) return;
    card.textContent = '';
    const days = Math.max(1, Math.round((Date.now() - due.t) / DAY));
    card.appendChild(el('div', 'b', '🔍 ' + days + ' day' + (days === 1 ? '' : 's') + ' since you changed your ' + KINDS[due.what][1].toLowerCase().replace(/ \(.*\)/, '') + (due.win && due.win !== 'all day' ? ' (' + due.win + ')' : '')));
    card.appendChild(el('p', 'muted small', due.from + ' → ' + due.to + (due.reasons.length ? ' · because: ' + due.reasons.join(', ') : '') + '. Did it help?'));
    const row = el('div', 'tune-btns');
    const see = el('button', 'btn primary slim', 'See before vs after'); see.type = 'button';
    see.addEventListener('click', () => { if (window.CGMHubExplore && window.CGMHubExplore.focusChange) window.CGMHubExplore.focusChange(due); });
    const ok = el('button', 'btn slim', 'Done'); ok.type = 'button';
    ok.addEventListener('click', () => { try { localStorage.setItem(DONE_KEY, JSON.stringify(done.concat([due._id]).slice(-100))); } catch (e) { /* ignore */ } card.hidden = true; });
    const why = el('button', 'btn slim', '🔬 Spikes & dips'); why.type = 'button';
    const whyBox = el('div', 'why-evidence'); whyBox.hidden = true;
    why.addEventListener('click', () => { whyBox.hidden = !whyBox.hidden; if (!whyBox.hidden && window.CGMHubWhy) window.CGMHubWhy.renderCompare(whyBox, due); });
    row.append(see, why, ok); card.appendChild(row); card.appendChild(whyBox);
  }

  wireLog();
  C.hooks.render.push(() => { renderCard(); });
  wireForm();
  C.hooks.render.push(() => { check(); });
  C.hooks.view.push((v) => { if (v === 'settings') render(); check(); });
  document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('#set-save, .exp-btn, .tune-btns button, #basal-save')) setTimeout(check, 800); }, true);

  window.CGMHubChanges = { list, check, KINDS, describe, openForm };
})();
