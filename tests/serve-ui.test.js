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
    req.method = 'GET'; req.url = url; req.headers = { host }; req.socket = {};
    const res = new ServerResponse(req);
    res.end = data => { resolve({ status: res.statusCode, headers: res.getHeaders(), body: String(data || '') }); return res; };
    app.handle(req, res, reject);
  });
}

describe('multitenant ui role: public boundary', function () {
  it('routes actual page rendering by public host and refuses unknown tenants without a listener', async function () {
    const themes = { 'one.example.test': 'default', 'two.example.test': 'modern' };
    const presentation = { resolve: async req => { const theme = themes[String(req.headers.host).split(':')[0]]; return theme && { theme }; } };
    const app = ui.createApp({ config: { version: 2, registry: { connectionEnv: 'UI_REGISTRY_PG' }, theme: 'default' }, presentation });
    const first = await request(app, 'one.example.test:8080');
    const second = await request(app, 'two.example.test:8080');
    assert.equal(first.status, 200); assert.equal(second.status, 200);
    // Each host renders with its own tenant's presentation. Core's pages now map both
    // ui theme values to the responsive page (lib/display-settings.js THEME_ALIASES);
    // the class carries the configured value.
    assert.match(first.body, /<html class="modern-ui theme-default">/);
    assert.match(second.body, /<html class="modern-ui theme-modern">/);
    assert.equal(first.headers['cache-control'], 'no-store');
    assert.equal(first.headers['referrer-policy'], 'no-referrer');
    assert.equal((await request(app, 'foreign.example.test')).status, 421);
    assert.equal((await request(app, 'one.example.test', '/admin')).status, 404);
  });

  it('renders the actual shipped pages and retains same-origin scripts and existing authentication UI', async function () {
    const ejs = require('ejs');
    for (const [route, page] of Object.entries(ui.PAGES)) {
      const html = await ejs.renderFile(path.resolve(__dirname, '../views', page.file), {
        ...page, locals: { bundle: '/bundle', mode: 'production', cachebuster: 'source-render' },
        settings: { theme: 'default' }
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
  const config = () => ({ version: 2, registry: { connectionEnv: 'UI_REGISTRY_PG', maxTenants: 2, refreshMs: 250, maxInflight: 2 }, theme: 'modern' });
  const request = (host, extra = {}) => ({ headers: { host, ...extra }, rawHeaders: ['Host', host, ...Object.entries(extra).flat()] });
  const resolverFactory = require('../lib/tenant-registry/resolver').createRegistryResolver;

  it('accepts exact v2 config and rejects source paths, a tenant list and unbounded inputs', function () {
    assert.equal(uiRegistry.parse(config()).theme, 'modern');
    for (const mutate of [c => { c.tenants = []; }, c => { c.registry.module = '/tmp/provider'; }, c => { c.registry.maxInflight = 0; }, c => { c.registry.maxTenants = 0; }, c => { c.registry.connectionEnv = 'invalid'; }, c => { c.theme = 'other'; }]) {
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
      await reader.start(); assert.equal((await reader.resolve(request('a.example.test'))).theme, 'modern');
      await assert.rejects(reader.resolve(request('new.example.test')), /TENANT_HOST_UNKNOWN/);
      aliases.set('new.example.test', { tenant: '22222222-2222-4222-8222-222222222222', state: 'active' }); revision = '2'; await reader.poll();
      assert.equal((await reader.resolve(request('new.example.test'))).theme, 'modern');
      const before = lookups; await reader.resolve(request('new.example.test')); assert.equal(lookups, before);
      for (const host of ['internal.svc.cluster.local', 'unregistered.example.test']) await assert.rejects(reader.resolve(request(host)), /TENANT_HOST_UNKNOWN/);
      await assert.rejects(reader.resolve(request('a.example.test', { 'x-forwarded-host': 'new.example.test' })), /TENANT_PROXY_UNTRUSTED/);
      await assert.rejects(reader.resolve(request('new.example.test', { 'x-resolved-tenant': aliases.get('a.example.test').tenant })), /TENANT_PROXY_UNTRUSTED/);
      aliases.delete('a.example.test'); revision = '3'; await reader.poll(); await assert.rejects(reader.resolve(request('a.example.test')), /TENANT_HOST_UNKNOWN/);
      for (let i = 0; i < 10; i++) { const host = 'known-' + i + '.example.test'; aliases.set(host, aliases.get('new.example.test')); await reader.resolve(request(host)); }
      assert.equal(reader.stats().cached, 2); assert.ok(reader.stats().evictions > 0);
      for (let i = 0; i < 1050; i++) await reader.resolve(request('unknown-' + i + '.example.test')).catch(() => {});
      assert.ok(reader.stats().negative <= 1024); assert.ok(reader.stats().cached <= 2);
      at = 1000; await reader.resolve(request('new.example.test')); assert.ok(lookups > before);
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
    const one = reader.resolve({}), two = reader.resolve({}); await assert.rejects(reader.resolve({}), /UI_REGISTRY_UNAVAILABLE/); resolve(); await Promise.all([one, two]); await reader.close(); await reader.close(); assert.equal(closed, 1); await assert.rejects(reader.resolve({}), /UI_REGISTRY_UNAVAILABLE/);
  });
});
