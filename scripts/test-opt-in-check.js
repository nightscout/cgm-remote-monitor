'use strict';

// The opt-in map's completeness check: every test file that stays pending until
// an environment flag, a PostgreSQL admin URI, a MongoDB URI or a Vault address
// enables it is listed in tests/tiers.json `needs`, and every listed file exists
// in the integration or measurement tier. `test-tiers.js check` and
// `test-tiers.js run --needs` call it.

const fs = require('node:fs');
const path = require('node:path');
const tiers = require('./test-tiers');

const ROOT = path.resolve(__dirname, '..');
const INVENTORY_TIERS = ['integration', 'measurement'];

// Inspect executable source, not mentions in fixture documents, comments or
// source-code examples. Babel is an existing direct test/build dependency; no
// repository Babel config/plugins or test code are executed by this parse.
function classifyOptInSource (text) {
  const babel = require('@babel/core');
  const ast = babel.parseSync(text, { configFile: false, babelrc: false, sourceType: 'unambiguous' });
  const reads = new Set(); let optIn = false, unknownEnvironmentRead = false;
  const member = p => p && (p.isMemberExpression() || p.isOptionalMemberExpression());
  function key (p, computed) {
    if (!computed && p.isIdentifier()) return p.node.name;
    if (p.isStringLiteral()) return p.node.value;
    if (p.isTemplateLiteral() && !p.node.expressions.length) return p.node.quasis[0].value.cooked;
    return null;
  }
  function processObject (p, seen = new Set()) {
    if (!p?.node) return false;
    if (p.isIdentifier({name: 'process'}) && !p.scope.getBinding('process')) return true;
    if (member(p) && key(p.get('property'), p.node.computed) === 'process' &&
        p.get('object').isIdentifier() && ['globalThis', 'global'].includes(p.node.object.name) && !p.scope.getBinding(p.node.object.name)) return true;
    if (p.isCallExpression() && p.get('callee').isIdentifier({name: 'require'}) && !p.scope.getBinding('require') &&
        p.node.arguments.length === 1 && p.get('arguments.0').isStringLiteral() && ['process', 'node:process'].includes(p.node.arguments[0].value)) return true;
    if (p.isIdentifier()) {
      const binding = p.scope.getBinding(p.node.name);
      if (!binding || seen.has(binding)) return false;
      seen.add(binding);
      if (binding.path.isVariableDeclarator() && binding.path.get('id').isIdentifier()) return processObject(binding.path.get('init'), seen);
      if (binding.path.isImportDefaultSpecifier() || binding.path.isImportNamespaceSpecifier()) return ['process', 'node:process'].includes(binding.path.parent.source.value);
    }
    return false;
  }
  function environment (p, seen = new Set()) {
    if (!p?.node) return false;
    if (member(p) && key(p.get('property'), p.node.computed) === 'env' && processObject(p.get('object'))) return true;
    if (!p.isIdentifier()) return false;
    const binding = p.scope.getBinding(p.node.name);
    if (!binding || seen.has(binding) || !binding.path.isVariableDeclarator()) return false;
    seen.add(binding);
    const declaration = binding.path;
    if (declaration.get('id').isIdentifier()) return environment(declaration.get('init'), seen);
    if (declaration.get('id').isObjectPattern() && processObject(declaration.get('init'))) {
      return declaration.get('id.properties').some(property => property.isObjectProperty() &&
        key(property.get('key'), property.node.computed) === 'env' && property.get('value').isIdentifier({name: p.node.name}));
    }
    return false;
  }
  function add (name) { if (typeof name === 'string') reads.add(name); }
  function pattern (p) {
    if (!p.isObjectPattern()) return;
    for (const property of p.get('properties')) if (property.isObjectProperty()) add(key(property.get('key'), property.node.computed));
  }
  function inspectMember (p) {
    const parent = p.parentPath;
    const writesOnly = parent.isAssignmentExpression({operator: '='}) && parent.node.left === p.node || parent.isUnaryExpression({operator: 'delete'});
    if (!writesOnly && environment(p.get('object'))) add(key(p.get('property'), p.node.computed));
  }
  // A copied, passed or dynamically indexed real environment cannot be
  // certified synthetic. Keep candidate files conservative on unresolved flow.
  function inspectEnvironmentUse (p) {
    if (!environment(p)) return;
    const parent = p.parentPath;
    if (member(parent) && parent.node.object === p.node) {
      if (key(parent.get('property'), parent.node.computed) === null) unknownEnvironmentRead = true;
      return;
    }
    if (parent.isVariableDeclarator() && parent.node.init === p.node &&
        (parent.get('id').isIdentifier() || parent.get('id').isObjectPattern() && !parent.node.id.properties.some(property => property.type === 'RestElement'))) return;
    if (parent.isAssignmentExpression() && parent.node.left === p.node) return;
    if (parent.isAssignmentExpression() && parent.node.right === p.node && parent.get('left').isObjectPattern()) return;
    unknownEnvironmentRead = true;
  }
  babel.traverse(ast, {
    MemberExpression (p) { inspectMember(p); inspectEnvironmentUse(p); },
    OptionalMemberExpression (p) { inspectMember(p); inspectEnvironmentUse(p); },
    ReferencedIdentifier: inspectEnvironmentUse,
    VariableDeclarator (p) { if (environment(p.get('init'))) pattern(p.get('id')); },
    AssignmentExpression (p) { if (environment(p.get('right'))) pattern(p.get('left')); },
    CallExpression (p) {
      const callee = p.get('callee');
      if (callee.isIdentifier({name: 'optInSuite'}) || member(callee) && key(callee.get('property'), callee.node.computed) === 'optInSuite') optIn = true;
      else if (callee.isIdentifier()) {
        const binding = callee.scope.getBinding(callee.node.name);
        if (binding?.path.isVariableDeclarator() && binding.path.get('id').isObjectPattern() &&
            binding.path.get('id.properties').some(property => property.isObjectProperty() &&
              key(property.get('key'), property.node.computed) === 'optInSuite' && property.get('value').isIdentifier({name: callee.node.name}))) optIn = true;
      }
    }
  });
  return { needed: reads.has('NS_TEST_POSTGRES_ADMIN_URI') || optIn && [...reads].some(name => name.startsWith('NS_')) ||
      unknownEnvironmentRead && (/NS_TEST_POSTGRES_ADMIN_URI/.test(text) || optIn && /\bNS_[A-Z0-9_]+\b/.test(text)),
    environmentReads: [...reads].sort(), optIn, unknownEnvironmentRead };
}

// The needs map must name files that exist, in the integration or measurement
// tier, and no opt-in test file may be missing from it: a new suite is added
// to tests/tiers.json `needs` (and to the docs table), never silently left out
// of the corpus.
function checkInventory ({ inventory = tiers.needsRows(), testFiles = tiers.listTestFiles(), tierOf = tiers.tierOf,
  readSource = file => fs.readFileSync(path.join(ROOT, file), 'utf8') } = {}) {
  const problems = [];
  const known = new Set(testFiles);
  const listed = new Set(inventory.map(suite => suite.file));
  for (const suite of inventory) {
    if (!known.has(suite.file)) problems.push(suite.file + ': in the inventory but not a test file');
    else if (!INVENTORY_TIERS.includes(tierOf(suite.file))) problems.push(suite.file + ': in tier ' + tierOf(suite.file) + ', not ' + INVENTORY_TIERS.join(' or '));
  }
  for (const file of known) {
    if (listed.has(file) || file.startsWith('tests/fixtures/')) continue;
    const text = readSource(file);
    // Avoid parsing unrelated files; these names alone never establish a read.
    if (!/NS_TEST_POSTGRES_ADMIN_URI|optInSuite|process/.test(text)) continue;
    try {
      const classified = classifyOptInSource(text);
      if (classified.needed) problems.push(file + ': opt-in test file missing from tests/tiers.json needs');
    } catch {
      problems.push(file + ': cannot classify opt-in source; inventory validation refuses a parse failure');
    }
  }
  return problems;
}

module.exports = { checkInventory, classifyOptInSource, INVENTORY_TIERS };
