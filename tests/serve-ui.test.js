'use strict';

// `nightscout multitenant ui` (moved from nightscout-deploy
// bindings/compose/multitenant/tests/compose-ui.test.js and ui-registry.test.js).
// covers: lib/server/serve/ui.js, lib/server/serve/ui-registry.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ui = require('../lib/server/serve/ui');
const uiRegistry = require('../lib/server/serve/ui-registry');
const BIN = path.resolve(__dirname, '../bin/nightscout.js');
const { Readable } = require('node:stream');
const { ServerResponse } = require('node:http');

// Exercise the real Express application without opening a listener or service.
function request(app, host, url = '/') {
  return new Promise((resolve, reject) => {
    const req = new Readable({ read() { this.push(null); } });
    req.method = 'GET'; req.url = url; req.headers = { host }; req.rawHeaders = host === undefined ? [] : ['Host', host]; req.socket = {};
    const res = new ServerResponse(req);
    res.end = data => { resolve({ status: res.statusCode, headers: res.getHeaders(), body: String(data || '') }); return res; };
    app.handle(req, res, reject);
  });
}

describe('multitenant ui role: public boundary', function () {
  it('renders the actual shipped pages and retains same-origin scripts and existing authentication UI', async function () {
    const ejs = require('ejs');
    for (const [route, page] of Object.entries(ui.PAGES)) {
      const html = await ejs.renderFile(path.resolve(__dirname, '../views', page.file), {
        ...page, locals: { bundle: '/bundle', mode: 'production', cachebuster: 'source-render' },
        settings: require('../lib/server/settings-from-env').parse({}).settings
      });
      assert.match(html, /\/bundle\/js\/bundle\.app\.js/);
      assert.match(html, /src="\/socket\.io\/socket\.io\.js"/);
      assert(!html.includes('synthetic-private-canary'), route);
    }
    const dashboard = fs.readFileSync(path.resolve(__dirname, '../views/index.html'), 'utf8');
    assert.match(dashboard, /authentication-status/);
    assert.equal(Object.hasOwn(ui.PAGES, '/admin'), false);
  });
});

describe('multitenant ui role: startup refusal names its cause', function () {
  this.timeout(20000);
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');
  let dir;
  before(function () { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-ui-refusal-')); });
  after(function () { fs.rmSync(dir, { recursive: true, force: true }); });
  // The shipping command, as the container runs it (exit 78 and one stderr line).
  function start (text, extra = {}) {
    const file = path.join(dir, 'ui.json'); fs.writeFileSync(file, text);
    const result = spawnSync(process.execPath, [BIN, 'multitenant', 'ui'],
      { env: { PATH: process.env.PATH, UI_PUBLIC_CONFIG: file, UI_PORT: '1', ...extra }, encoding: 'utf8', timeout: 10000 });
    return { status: result.status, stderr: result.stderr };
  }

  it('prints the bounded reader code and message, without the configuration contents', function () {
    const marker = 'SYNTHETIC_UI_MARKER';
    const big = start(JSON.stringify({ version: 2, pad: marker + 'x'.repeat(1048576) }));
    assert.equal(big.status, 78);
    assert.equal(big.stderr,'UI_STARTUP_REFUSED: UI_PUBLIC_CONFIG_TOO_LARGE\n');
    const bad = start('{"' + marker + '": ');
    assert.equal(bad.stderr,'UI_STARTUP_REFUSED: UI_PUBLIC_CONFIG_INVALID_JSON\n');
    for (const result of [big, bad]) assert.ok(!result.stderr.includes(marker));
  });

  it('refuses an unknown configuration version (exit 78, UI_REGISTRY_CONFIG_INVALID)', function () {
    const unknown = { version: 1, tenants: [{ aliases: ['one.example.test'] }] };
    for (const value of [unknown, { version: 3, registry: { connectionEnv: 'UI_REGISTRY_PG' } }]) {
      assert.throws(() => ui.parseConfig(value), /UI_REGISTRY_CONFIG_INVALID/);
    }
    const result = start(JSON.stringify(unknown));
    assert.equal(result.status, 78);
    assert.equal(result.stderr, 'UI_STARTUP_REFUSED: UI_REGISTRY_CONFIG_INVALID\n');
  });

  it('refuses to share its process with another role (exit 64)', function () {
    const result = spawnSync(process.execPath, [BIN, 'multitenant', 'ui,api'], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
    assert.equal(result.status, 64);
    assert.match(result.stderr, /ui runs alone in its process/);
  });
});

describe('multitenant ui role: registry reader (UI_PUBLIC_CONFIG version 2)', function () {
  const config = () => ({ version: 2, registry: { connectionEnv: 'UI_REGISTRY_PG', maxTenants: 2, refreshMs: 250, maxInflight: 2 } });
  const request = (host, extra = {}) => ({ headers: { host, ...extra }, rawHeaders: ['Host', host, ...Object.entries(extra).flat()] });
  const resolverFactory = require('../lib/tenant-registry/resolver').createRegistryResolver;

  it('accepts exact v2 config and rejects source paths, a tenant list and unbounded inputs', function () {
    assert.deepEqual(uiRegistry.parse(config()), { connectionEnv: 'UI_REGISTRY_PG', maxTenants: 2, refreshMs: 250, maxInflight: 2 });
    for (const mutate of [c => { c.tenants = []; }, c => { c.registry.module = '/tmp/provider'; }, c => { c.registry.maxInflight = 0; }, c => { c.registry.maxTenants = 0; }, c => { c.registry.connectionEnv = 'invalid'; }, c => { c.theme = 'default'; }]) {
      const value = config(); mutate(value); assert.throws(() => uiRegistry.parse(value), /UI_REGISTRY_CONFIG_INVALID/);
    }
  });

  it('start check refuses a login that cannot log in or can bypass row-level security (C6(1))', async function () {
    const base = { rolcanlogin: true, rolsuper: false, rolbypassrls: false };
    await uiRegistry.authority({ readOnly: async () => ({ rows: [base] }) });
    for (const key of Object.keys(base)) {
      const row = { ...base, [key]: !base[key] };
      await assert.rejects(uiRegistry.authority({ readOnly: async () => ({ rows: [row] }) }), /UI_REGISTRY_AUTHORITY_UNSAFE/);
    }
  });

  it('the resolver admits a new alias on revision, refuses removed/private/conflicting hosts and bounds both caches', async function () {
    let revision = '1', lookups = 0, at = 0;
    const aliases = new Map([['a.example.test', { tenant: '11111111-1111-4111-8111-111111111111', state: 'active' }]]);
    const store = { revision: async () => revision, entry: async () => { throw new Error('UI must never request tenant attributes'); }, lookup: async host => { lookups++; const found = aliases.get(host); return found ? { ...found, kind: 'alias' } : null; } };
    const reader = uiRegistry.create({ settings: uiRegistry.parse(config()), store, resolverFactory, resolverOptions: { now: () => at, schedule: () => null, cancel: () => {} } });
    try {
      await reader.start(); assert.equal(await reader.resolveTenant(request('a.example.test')), '11111111-1111-4111-8111-111111111111');
      await assert.rejects(reader.resolveTenant(request('new.example.test')), /TENANT_HOST_UNKNOWN/);
      aliases.set('new.example.test', { tenant: '22222222-2222-4222-8222-222222222222', state: 'active' }); revision = '2'; await reader.poll();
      assert.equal(await reader.resolveTenant(request('new.example.test')), '22222222-2222-4222-8222-222222222222');
      const before = lookups; await reader.resolveTenant(request('new.example.test')); assert.equal(lookups, before);
      for (const host of ['internal.svc.cluster.local', 'unregistered.example.test']) await assert.rejects(reader.resolveTenant(request(host)), /TENANT_HOST_UNKNOWN/);
      await assert.rejects(reader.resolveTenant(request('a.example.test', { 'x-forwarded-host': 'new.example.test' })), /TENANT_PROXY_UNTRUSTED/);
      await assert.rejects(reader.resolveTenant(request('new.example.test', { 'x-resolved-tenant': aliases.get('a.example.test').tenant })), /TENANT_PROXY_UNTRUSTED/);
      aliases.delete('a.example.test'); revision = '3'; await reader.poll(); await assert.rejects(reader.resolveTenant(request('a.example.test')), /TENANT_HOST_UNKNOWN/);
      for (let i = 0; i < 10; i++) { const host = 'known-' + i + '.example.test'; aliases.set(host, aliases.get('new.example.test')); await reader.resolveTenant(request(host)); }
      assert.equal(reader.stats().cached, 2); assert.ok(reader.stats().evictions > 0);
      for (let i = 0; i < 1050; i++) await reader.resolveTenant(request('unknown-' + i + '.example.test')).catch(() => {});
      assert.ok(reader.stats().negative <= 1024); assert.ok(reader.stats().cached <= 2);
      at = 1000; await reader.resolveTenant(request('new.example.test')); assert.ok(lookups > before);
    } finally { await reader.close(); }
  });

  it('reads the registry login as every role reads a secret: the variable, its _FILE, or the secrets directory', async function () {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ns-ui-secret-'));
    try {
      const settings = require('../lib/server/serve/deployment-settings');
      fs.writeFileSync(path.join(dir, 'ui_registry_pg'), 'postgres://ui:synthetic@127.0.0.1:1/ns\n', { mode: 0o600 });
      assert.equal(settings.secret({ NS_SECRETS_DIR: dir }, 'UI_REGISTRY_PG'), 'postgres://ui:synthetic@127.0.0.1:1/ns');
      // No login anywhere: the reader refuses before connecting.
      await assert.rejects(uiRegistry.open({ config: config(), source: { NS_SECRETS_DIR: path.join(dir, 'absent') } }), /UI_REGISTRY_CONNECTION_REQUIRED/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('in-flight unknown hosts have a fixed refusal budget and the owned connection closes once', async function () {
    let resolve, closed = 0; const hold = new Promise(done => { resolve = done; });
    const reader = uiRegistry.create({ settings: uiRegistry.parse(config()), store: {}, resolverFactory: () => ({ start: async () => {}, resolve: () => hold, poll: async () => {}, stats: () => ({}), close: () => {} }), close: async () => { closed++; } });
    const one = reader.resolveTenant({}), two = reader.resolveTenant({}); await assert.rejects(reader.resolveTenant({}), /UI_REGISTRY_UNAVAILABLE/); resolve(); await Promise.all([one, two]); await reader.close(); await reader.close(); assert.equal(closed, 1); await assert.rejects(reader.resolveTenant({}), /UI_REGISTRY_UNAVAILABLE/);
  });
});

// BF-262: the ui renders every page with the requesting tenant's resolved
// THEME, PALETTE and READINGS, read as the api reads them (the tenant settings
// store, lib/tenant-settings/component.js resolveEffectiveSettings, then
// lib/server/tenant-app/presentation-environment.js), and equal to a single
// site's render of the same environment (lib/server/settings-from-env.js parse,
// as lib/server/env.js reads THEME, PALETTE and READINGS).
describe('multitenant ui role: each tenant renders with its display settings, as a single site does (BF-262)', function () {
  const ejs = require('ejs');
  const fromEnv = require('../lib/server/settings-from-env');
  const { resolveEffectiveSettings } = require('../lib/tenant-settings/component');
  const resolverFactory = require('../lib/tenant-registry/resolver').createRegistryResolver;
  const POLICY = Object.freeze({ generation: 1, deployment: {}, overrides: {} });
  // Synthetic tenants: host, tenant id, stored environment document.
  const TENANTS = [
    ['immersive.example.test', '11111111-1111-4111-8111-111111111111', { THEME: 'immersive' }],
    ['reserved.example.test', '22222222-2222-4222-8222-222222222222', { THEME: 'reserved', READINGS: 'line' }],
    ['classic.example.test', '33333333-3333-4333-8333-333333333333', { THEME: '2014' }],
    ['contrast.example.test', '44444444-4444-4444-8444-444444444444', { PALETTE: 'high-contrast' }],
    ['unset.example.test', '55555555-5555-4555-8555-555555555555', {}]
  ];
  const config = () => ({ version: 2, registry: { connectionEnv: 'UI_REGISTRY_PG', maxTenants: 8, refreshMs: 250, maxInflight: 8 } });
  // The page head a single site and the ui must agree on: the <html> classes and the viewport.
  const head = html => ({ html: (html.match(/<html[^>]*>/) || [null])[0], viewport: (html.match(/<meta name="viewport"[^>]*>/) || [null])[0] });
  const singleSite = (page, environment) => ejs.renderFile(path.resolve(__dirname, '../views', page.file), {
    ...page, locals: { bundle: '/bundle', mode: 'production', cachebuster: 'x' }, settings: fromEnv.parse(environment).settings
  }).then(head);
  let reader, reads;
  function open (environmentOf = tenant => TENANTS.find(row => row[1] === tenant)[2]) {
    reads = [];
    const store = { revision: async () => '1', entry: async () => { throw new Error('UI must never request tenant attributes'); },
      lookup: async host => { const row = TENANTS.find(([name]) => name === host); return row ? { tenant: row[1], state: 'active', kind: 'alias' } : null; } };
    const display = { read: async tenant => { reads.push(tenant); return resolveEffectiveSettings({ version: 1, values: {}, environment: environmentOf(tenant) }, POLICY); } };
    reader = uiRegistry.create({ settings: uiRegistry.parse(config()), store, display, resolverFactory,
      resolverOptions: { schedule: () => null, cancel: () => {} } });
    return reader.start().then(() => ui.createApp({ config: config(), presentation: reader }));
  }
  afterEach(async function () { if (reader) await reader.close(); reader = undefined; });

  it('renders /, /food, /profile and /report for THEME immersive, reserved, 2014, PALETTE high-contrast and none set as a single site does', async function () {
    const app = await open();
    for (const [host, tenant, environment] of TENANTS) {
      for (const [route, page] of Object.entries(ui.PAGES)) {
        const served = await request(app, host, route);
        assert.equal(served.status, 200, host + route);
        assert.deepEqual(head(served.body), await singleSite(page, environment), host + route);
      }
      assert.ok(reads.includes(tenant), 'the tenant\'s own settings were read: ' + host);
    }
    // The classes a stylesheet and the client use (lib/display-settings.js htmlClasses), not a deployment value.
    const contrast = head((await request(app, 'contrast.example.test')).body).html;
    assert.equal(contrast, '<html class="modern-ui ' + require('../lib/display-settings').htmlClasses({ palette: 'high-contrast' }).join(' ') + '">');
    assert.match(head((await request(app, 'classic.example.test')).body).viewport, /user-scalable=0/);
    const page = await request(app, 'immersive.example.test');
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    assert.equal((await request(app, 'foreign.example.test')).status, 421);
    assert.equal((await request(app, 'immersive.example.test', '/admin')).status, 404);
  });

  it('reads the settings afresh for each page, so a changed setting renders on the next load', async function () {
    let theme = 'immersive';
    const app = await open(() => ({ THEME: theme }));
    assert.match(head((await request(app, 'unset.example.test')).body).html, /theme-immersive/);
    theme = '2014';
    assert.equal(head((await request(app, 'unset.example.test')).body).html, (await singleSite(ui.PAGES['/'], { THEME: '2014' })).html);
  });

  it('answers 503 when the tenant\'s settings cannot be read, never another tenant\'s or a default page', async function () {
    const app = await open(() => { throw Object.assign(new Error('SETTINGS_POLICY_UNAVAILABLE'), { code: 'SETTINGS_POLICY_UNAVAILABLE' }); });
    assert.equal((await request(app, 'immersive.example.test')).status, 503);
    assert.equal((await request(app, 'foreign.example.test')).status, 421);
    assert.equal((await request(app, 'immersive.example.test', '/healthz')).status, 200);
  });

  it('refuses a configuration carrying the retired deployment theme like any unknown field', function () {
    assert.throws(() => uiRegistry.parse({ ...config(), theme: 'default' }), /UI_REGISTRY_CONFIG_INVALID/);
    assert.throws(() => ui.parseConfig({ ...config(), theme: 'default' }), /UI_REGISTRY_CONFIG_INVALID/);
  });
});
