'use strict';

/*
 * svelte-require-hook.js
 *
 * Makes the Mocha/jsdom suites able to require() Svelte 5 report views
 * (`.svelte` files) exactly like the webpack build does. Compiled components
 * normally come out of svelte-loader during the bundle build; here the same
 * compiler output is transformed from ESM to CommonJS, cached next to
 * node_modules, and exposed with lib/report/svelte-mount already remapped to
 * tests/svelte-mount.js so plug-in html() functions mount in jsdom too.
 *
 * Called from tests/hooks.js (see `--require ./tests/hooks.js` in package.json).
 */

const Module = require('module');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const compiler = require('svelte/compiler');

// Svelte's client output is ESM. Rewrite the few import/export forms it emits
// into CommonJS so `require()` can load it. Relative specifiers are resolved
// against the *source* .svelte file, because the compiled output is cached in a
// different directory (node_modules/.cache) where `../d3.mjs` etc. would not
// resolve. Bare specifiers (svelte internals) are left alone.
const IDENT = '[A-Za-z_$][\\w$]*';

function relativeSpecifier (spec) {
  return typeof spec === 'string' && (spec[0] === '.' || spec.indexOf('node_modules') === 0);
}
function toCommonJS (code, filename) {
  const base = path.dirname(filename);
  const svelteRoot = path.dirname(require.resolve('svelte/package.json'));
  const resolve = function (spec) {
    // The public 'svelte' import must come from the client runtime, matching
    // the webpack build. Node's default require('svelte') resolves to the
    // server build, whose setContext/getContext are unaware of the client
    // mounted component and would throw lifecycle_outside_component.
    if (spec === 'svelte') return path.join(svelteRoot, 'src/index-client.js');
    if (!relativeSpecifier(spec)) return spec;
    return path.resolve(base, spec);
  };
  code = code.replace(/^import '([^']+)';/gm, function (match, spec) {
    return "require('" + resolve(spec) + "');";
  });
  code = code.replace(new RegExp('^import \\* as (' + IDENT + ') from \'([^\']+)\';', 'gm'), function (match, name, spec) {
    return "const " + name + " = require('" + resolve(spec) + "');";
  });
  code = code.replace(new RegExp('^import (' + IDENT + ') from \'([^\']+)\';', 'gm'), function (match, name, spec) {
    // default import of another .svelte component; require resolves it through
    // the .svelte hook and returns the component function itself
    return "const " + name + " = require('" + resolve(spec) + "');";
  });
  code = code.replace(new RegExp('^import \\{ ([^}]+) \\} from \'([^\']+)\';', 'gm'), function (match, names, spec) {
    // named import (e.g. { setContext } from 'svelte'); require resolves bare
    // specifiers via Node, relative ones through the .svelte hook
    return "const { " + names + " } = require('" + resolve(spec) + "');";
  });
  code = code.replace(new RegExp('^export default function (' + IDENT + ')?', 'm'), 'module.exports = function');
  return code;
}

function compileAndCache (module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const out = compiler.compile(source, {generate: 'client', css: 'injected'});

  const svelteRoot = path.dirname(require.resolve('svelte/package.json'));
  const cacheDir = path.join(path.dirname(svelteRoot), '.cache', 'ns-svelte-test');
  fs.mkdirSync(cacheDir, { recursive: true });
  const tmp = path.join(cacheDir, crypto.createHash('md5').update(filename).digest('hex') + '.cjs');
  fs.writeFileSync(tmp, toCommonJS(out.js.code, filename));

  delete require.cache[tmp];
  const loaded = require(tmp);
  // svelte-loader exports the component as the module default. Keep that
  // contract here so `require('...view.svelte').default` works like in the
  // webpack bundle.
  module.exports = loaded;
  if (loaded && !loaded.default) { loaded.default = loaded; }
  if (!module.default) { module.default = loaded; }
}

module.exports.install = function install () {
  if (Object.prototype.hasOwnProperty.call(Module._extensions, '.svelte')) {
    throw new Error('svelte-require-hook: .svelte extension already registered');
  }
  Module._extensions['.svelte'] = compileAndCache;

  // plug-in html() functions do `require('../report/svelte-mount')`; in tests
  // that must resolve to the jsdom node mount (a plain CJS function).
  const mountPath = require.resolve('../lib/report/svelte-mount');
  require.cache[mountPath] = {
    id: mountPath,
    filename: mountPath,
    loaded: true,
    exports: require('./svelte-mount')
  };
};
