'use strict';
// covers: lib/migrations/catalogue.js
// covers: lib/migrations/released-ledger.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const catalogue = require('../lib/migrations/catalogue');
const ledger = require('../lib/migrations/released-ledger');

const candidates = path.join(__dirname, '..', 'migrations', 'candidates');
const files = fs.readdirSync(candidates).filter(n => n.endsWith('.json')).sort();
const read = file => JSON.parse(fs.readFileSync(path.join(candidates, file), 'utf8'));
const typed = () => files.flatMap(file => read(file).migrations.filter(m => m.operation).map(m => ({ file, m })));

// Every builder that renders a typed operation, made to emit different SQL,
// as an edit to the builder after the baseline would.
const BUILDERS = [['../lib/storage/lean-clinical-layout', 'build'], ['../lib/storage/devicestatus-sealing', 'build'],
  ['../lib/storage/clinical-storage-size-sql', 'build'], ['../lib/storage/clinical-storage-size-sql', 'removal'],
  ['../lib/storage/identifier-array-index-sql', 'build'], ['../lib/tenant-lifecycle/tenant-insertion-sql', 'build'],
  ['../lib/tenant-lifecycle/tenant-insertion-sql', 'bindingCorrectionUp'], ['../lib/pgstream/realtime-receipt-removal-sql', 'build']];
function editBuilders () {
  const undo = BUILDERS.map(([mod, fn]) => {
    const target = require(mod), original = target[fn];
    target[fn] = (...args) => {
      const out = original(...args);
      return Array.isArray(out) ? [...out, 'DROP TABLE builder_edited_after_baseline'] : { ...out, up: [...out.up, 'DROP TABLE builder_edited_after_baseline'] };
    };
    return () => { target[fn] = original; };
  });
  return () => undo.forEach(f => f());
}

describe('forward-only migrations', function () {
  const released = ledger.parse(ledger.snapshot('synthetic-baseline'));
  const render = (m, options) => catalogue.renderMigration(m, 'tenant_ns', 'tenant_keys', options);

  describe('F1: a released typed migration is a literal', function () {
    it('has typed operations in the catalogues this test freezes', function () {
      assert.ok(typed().length >= 10);
    });

    it('validates and renders the same after every builder is edited', function () {
      const before = typed().map(({ m }) => render(m));
      const restore = editBuilders();
      try {
        files.forEach(file => catalogue.validateCatalogue(read(file), { released }));
        const after = typed().map(({ m }) => render(m, { released }));
        assert.deepEqual(after, before);
      } finally { restore(); }
    });

    it('control: a typed migration outside the ledger still follows its builder', function () {
      const restore = editBuilders();
      try {
        for (const { m } of typed()) {
          assert.throws(() => catalogue.validateCatalogue({ version: 1, migrations: [m] }, { released: null }), { code: 'MIG_OPERATION_SQL' }, m.name);
        }
      } finally { restore(); }
    });

    it('control: a rehashed edit of a released typed migration is not frozen', function () {
      const { m } = typed().find(entry => entry.m.operation.kind === 'lean-clinical-v1');
      const up = [...m.up, 'CREATE TABLE extra (id integer)'];
      assert.throws(() => catalogue.validateCatalogue({ version: 1, migrations: [{ ...m, up, checksum: catalogue.checksum(up) }] }, { released }),
        { code: 'MIG_OPERATION_SQL' });
    });
  });

  describe('F2: the released ledger is a prefix of the current ledger', function () {
    const current = () => ledger.snapshot('current').catalogues;

    it('holds for the ledger in migrations/released', function () {
      const real = ledger.load();
      if (!real) return this.skip(); // no baseline yet: taken after the squash in I3 phase 2
      assert.deepEqual(ledger.prefixProblems(real, current()), []);
    });

    it('accepts appended migrations and refuses an altered, reordered or removed released one', function () {
      assert.deepEqual(ledger.prefixProblems(released, current()), []);
      const grown = current();
      grown['postgres-settings-v1.json'] = [...grown['postgres-settings-v1.json'], { name: '0002_next', checksum: 'a'.repeat(64) }];
      assert.deepEqual(ledger.prefixProblems(released, grown), []);
      const altered = current();
      altered['postgres-settings-v1.json'] = [{ ...altered['postgres-settings-v1.json'][0], checksum: 'b'.repeat(64) }];
      assert.match(ledger.prefixProblems(released, altered).join(), /changed its checksum/);
      const reordered = current();
      reordered['postgres-entries-v1.json'] = [...reordered['postgres-entries-v1.json']].reverse();
      assert.match(ledger.prefixProblems(released, reordered).join(), /is not at position/);
      const removed = current();
      delete removed['postgres-food-v1.json'];
      assert.match(ledger.prefixProblems(released, removed).join(), /catalogue removed/);
    });

    it('the released-ledger tool checks the current ledger and refuses a bad command', function () {
      const { spawnSync } = require('node:child_process');
      const tool = path.join(__dirname, '..', 'scripts', 'released-ledger.js');
      assert.equal(spawnSync(process.execPath, [tool, 'check']).status, 0);
      assert.equal(spawnSync(process.execPath, [tool]).status, 2);
    });
  });

  describe('F5: a plain-SQL delta names the installation schemas with two tokens', function () {
    const up = ['CREATE VIEW ' + catalogue.INSERTION_NAMESPACE + '.synthetic_keys AS SELECT * FROM ' + catalogue.STORAGE_KEYS_NAMESPACE + '.storage_tenant_keys'];
    const delta = { name: '0002_synthetic_keys_view', up, checksum: catalogue.checksum(up) };

    it('renders both tokens to the bound names and keeps the checksum namespace-independent', function () {
      assert.deepEqual(render(delta), ['CREATE VIEW tenant_ns.synthetic_keys AS SELECT * FROM tenant_keys.storage_tenant_keys']);
      assert.deepEqual(catalogue.renderMigration(delta, 'other_ns', 'other_keys'),
        ['CREATE VIEW other_ns.synthetic_keys AS SELECT * FROM other_keys.storage_tenant_keys']);
    });

    it('refuses a storage-keys token without a distinct explicit binding', function () {
      for (const keys of [undefined, 'tenant_ns', 'public']) {
        assert.throws(() => catalogue.renderMigration(delta, 'tenant_ns', keys), { code: 'MIG_STORAGE_KEYS_BINDING' });
      }
    });

    it('leaves a delta without tokens untouched', function () {
      const plain = ['CREATE TABLE sample (id integer)'];
      assert.deepEqual(render({ name: '0002_plain', up: plain, checksum: catalogue.checksum(plain) }), plain);
    });
  });
});
