'use strict';

const assert = require('node:assert/strict');
const path = require('path');
const moment = require('moment-timezone');
const createProfile = require('../lib/profilefunctions');
const {createSecureDOM} = require('./fixtures/secure-jsdom');
const globals = require('./fixtures/dom-globals');

// Svelte report views mount through the client runtime (see tests/svelte-mount.js),
// which has its own scheduler, so flush through it to force DOM updates.
const svelteRoot = path.dirname(require.resolve('svelte/package.json'));
const {flushSync: flushSvelte} = require(path.join(svelteRoot, 'src/index-client.js'));

const store = {
  Default: {
    units: 'mg/dl', dia: 4, timezone: 'UTC', carbs_hr: 20,
    basal: [{time: '00:00', value: 1}, {time: '12:00', value: 2}],
    carbratio: [{time: '00:00', value: 10}],
    sens: [{time: '00:00', value: 50}],
    target_low: [{time: '00:00', value: 90}],
    target_high: [{time: '00:00', value: 120}]
  }
};

describe('Profiles report', function () {
  let env, state, plugin, records;

  beforeEach(function () {
    env = createSecureDOM('<div id="holder"></div>');
    state = globals.installDomGlobals(env);
    env.window.moment = moment;
    const profile = createProfile(null, {moment});
    records = [
      {startDate: '2026-01-01T00:00:00Z', defaultProfile: 'Default', store: structuredClone(store)},
      {startDate: '2026-02-01T00:00:00Z', defaultProfile: 'Other', store: {Other: structuredClone(store.Default)}}
    ];
    profile.loadData(structuredClone(records));
    env.window.Nightscout = {client: {sbx: {data: {profile}}, translate: value => value, settings: {}}};
    plugin = require('../lib/report_plugins/profiles')();
  });

  afterEach(function (done) {
    // clean up after the mounted Svelte view is no longer needed
    setTimeout(function () {
      delete require.cache[require.resolve('../lib/report_plugins/profiles')];
      globals.restoreDomGlobals(state);
      done();
    }, 10);
  });

  const q = selector => env.document.querySelector(selector);
  const all = selector => Array.from(env.document.querySelectorAll(selector));
  const profiles = () => all('[data-testid="profile-card"]');
  const activeName = () => q('[data-testid="profile-card"][data-active="true"]').getAttribute('data-name');

  // Mounting goes through the real presenter (module-level view instance), then
  // a report() pass pushes the computed data into the Svelte view. The control
  // state lives in Svelte, so every state change is followed by flushSync().
  function render () {
    const node = plugin.html(env.window.Nightscout.client);
    env.window.$('body').append(node);
    plugin.report({profiles: records});
    flushSvelte();
    return node.svelteInstance;
  }

  it('exposes plugin metadata', function () {
    assert.equal(plugin.name, 'profiles');
    assert.equal(plugin.pluginType, 'report');
  });

  it('lists every database record and shows the active profile first', function () {
    render();
    assert.equal(all('[data-testid="profiles-select"] option').length, 2);
    assert.equal(profiles().length, 1);
    assert.equal(profiles()[0].getAttribute('data-name'), 'Default');
    assert.equal(profiles()[0].getAttribute('data-active'), 'true');
  });

  it('computes the total daily basal and shows profile stats', function () {
    render();
    const text = q('[data-testid="profile-card"]').textContent;
    assert.match(text, /36/); // 1*12 + 2*12
    assert.match(text, /mg\/dl/);
    assert.match(text, /UTC/);
  });

  it('renders range tables with a header row and the last range ending at 24:00', function () {
    render();
    const table = all('[data-testid="profiles-ranges"]')[2]; // basal
    assert.equal(table.querySelectorAll('tr').length, 3); // header + 2 ranges
    const rows = table.querySelectorAll('tbody tr');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].querySelector('.profiles-time').textContent, '00:00–12:00');
    assert.equal(rows[0].querySelector('.profiles-value').textContent, '1.00');
    assert.equal(rows[1].querySelector('.profiles-time').textContent, '12:00–24:00');
    assert.equal(rows[1].querySelector('.profiles-value').textContent, '2.00');
  });

  it('shows target low and high together', function () {
    render();
    const ranges = all('[data-testid="profiles-ranges"]');
    assert.equal(ranges[3].querySelector('.profiles-value').textContent, '90 – 120');
  });

  it('marks the active profile with an Active badge and orders it first', function () {
    records[0].store.Other2 = structuredClone(store.Default);
    records[0].defaultProfile = 'Other2';
    render();
    const cards = profiles();
    assert.equal(cards.length, 2);
    assert.equal(cards[0].getAttribute('data-name'), 'Other2');
    assert.equal(cards[0].getAttribute('data-active'), 'true');
    assert.match(cards[0].querySelector('[data-testid="profile-card-name"]').textContent, /\(Active\)/);
    assert.equal(cards[1].getAttribute('data-name'), 'Default');
    assert.doesNotMatch(cards[1].querySelector('[data-testid="profile-card-name"]').textContent, /\(Active\)/);
  });

  it('draws a step chart per metric, with a synthetic first step when no entry starts at 00:00', function () {
    records[0].store.Default.sens = [{time: '06:00', value: 40}];
    render();
    const charts = all('svg[data-testid="profiles-step-chart"]');
    assert.equal(charts.length, 4);
    const geom = JSON.parse(charts[1].getAttribute('data-geom'));
    assert.equal(geom.steps.length, 2);
    assert.equal(geom.steps[0].h, 0);
    assert.equal(geom.steps[0].v, 40);
    assert.equal(geom.steps[0].syn, true);
    assert.equal(charts[1].querySelectorAll('circle.profiles-step-dot').length, 1);
  });

  it('supports timeAsSeconds for step positions', function () {
    records[0].store.Default.basal = [{time: '00:00', timeAsSeconds: 0, value: 1}, {time: '06:00', timeAsSeconds: 21600, value: 3}];
    render();
    const geom = JSON.parse(all('svg[data-testid="profiles-step-chart"]')[2].getAttribute('data-geom'));
    assert.deepEqual(geom.steps.map(s => s.h), [0, 6]);
    assert.match(q('[data-testid="profile-card"]').textContent, /60/); // 1*6 + 3*18
  });

  it('renders the timeline with one selectable item per record', function () {
    render();
    const items = all('#profiles-timeline [data-record]');
    assert.equal(items.length, 2);
    assert.equal(items[0].getAttribute('aria-pressed'), 'true');
    assert.equal(items[1].getAttribute('aria-pressed'), 'false');
  });

  it('switches record when a timeline item is clicked', function () {
    render();
    q('#profiles-timeline [data-record="1"]').dispatchEvent(new env.window.MouseEvent('click', {bubbles: true}));
    flushSvelte();
    assert.equal(activeName(), 'Other');
    assert.equal(all('#profiles-timeline [data-record]')[1].getAttribute('aria-pressed'), 'true');
  });

  it('switches record with the Enter key but ignores other keys', function () {
    render();
    const item = q('#profiles-timeline [data-record="1"]');
    item.dispatchEvent(new env.window.KeyboardEvent('keydown', {key: 'a', bubbles: true}));
    flushSvelte();
    assert.equal(activeName(), 'Default');
    item.dispatchEvent(new env.window.KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
    flushSvelte();
    assert.equal(activeName(), 'Other');
  });

  it('does not stack handlers when the report is rendered again', function () {
    const view = render();
    plugin.report({profiles: records});
    flushSvelte();
    assert.equal(profiles().length, 1);
    q('#profiles-timeline [data-record="1"]').dispatchEvent(new env.window.MouseEvent('click', {bubbles: true}));
    flushSvelte();
    assert.equal(profiles().length, 1);
    void view;
  });

  it('escapes markup in profile names and attributes', function () {
    records[0].store = {
      '<b>x</b>': structuredClone(store.Default),
      '<img src=x onerror=alert(1)>': structuredClone(store.Default)
    };
    records[0].defaultProfile = '<b>x</b>';
    render();
    assert.equal(all('#profiles-chart img').length, 0);
    const cards = profiles();
    assert.equal(cards.length, 2);
    assert.equal(cards[0].getAttribute('data-name'), '<b>x</b>');
    // names render as plain text, never as injected markup
    cards.forEach(card => assert.equal(card.querySelector('[data-testid="profile-card-name"]').childElementCount, 0));
    assert.equal(cards[1].querySelector('[data-testid="profile-card-name"]').textContent, '<img src=x onerror=alert(1)>');
  });

  it('shows a cursor value and highlights the row on pointer move', function () {
    render();
    const svg = all('svg[data-testid="profiles-step-chart"]')[2];
    svg.getBoundingClientRect = () => ({left: 0, width: 400});
    const ev = new env.window.MouseEvent('pointermove', {clientX: 300, bubbles: true});
    svg.dispatchEvent(ev);
    flushSvelte();
    assert.equal(svg.querySelector('.profiles-cursor').getAttribute('visibility'), 'visible');
    assert.match(svg.querySelector('.profiles-cursor-text').textContent, /^\d\d:\d\d {2}2(?:\.0{3})?$/);
    assert.equal(all('.profiles-hl').length > 0, true);
    svg.dispatchEvent(new env.window.MouseEvent('pointerleave', {bubbles: false}));
    flushSvelte();
  });

  it('renders an empty state when there are no profile records', function () {
    records = [];
    render();
    assert.equal(profiles().length, 0);
    assert.equal(all('#profiles-timeline [data-record]').length, 0);
    assert.equal(q('#profiles-chart').textContent.trim(), '');
  });

  it('shows loopSettings only when present', function () {
    render();
    assert.equal(q('[data-testid="loop-card"]'), null);
    records[0].loopSettings = {
      dosingEnabled: true, maximumBasalRatePerHour: 5, maximumBolus: 10, deviceToken: 'secret',
      preMealTargetRange: [80, 90],
      overridePresets: [{name: 'Sport', symbol: 'X', duration: 3600, targetRange: [140, 160], insulinNeedsScaleFactor: 0.8}]
    };
    render();
    const text = q('[data-testid="loop-card"]').textContent;
    assert.match(text, /Maximum bolus/);
    assert.match(text, /80–90/);
    assert.match(text, /Sport/);
    assert.match(text, /80 %/);
    assert.doesNotMatch(text, /secret/);
  });
});
