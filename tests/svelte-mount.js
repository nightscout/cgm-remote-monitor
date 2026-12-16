'use strict';

/*
 * svelte-mount.js
 *
 * jsdom-capable mount for compiled Svelte 5 report views
 * (REPORTS-concept_DE.md, Abschnitt 4 und 9). In the browser, plug-in html()
 * functions mount views through lib/report/svelte-mount.js, which binds the
 * Svelte client runtime that webpack resolves for the bundle. Node's
 * `require('svelte')` resolves to the server build instead, whose mount()
 * throws, so jsdom tests use the Svelte client runtime directly. tests/hooks.js
 * remaps lib/report/svelte-mount to this module through the require cache.
 */

var path = require('path');

// Svelte's client init_operations reads Element.prototype, Node.prototype, ...
// which the browser provides as globals but plain jsdom installs do not. Copy
// whatever constructor-like globals the jsdom window exposes (Element etc.,
// plus MutationObserver and the media elements Svelte's event() delegate path
// references at mount) onto the Node global object. These must always be bound
// to the *current* jsdom window: Svelte derives per-node setter sets by walking
// an element's prototype chain up to Element.prototype, and lazily-created SVG
// templates belong to whichever window was active when they were first built.
// Binding them per mount keeps Element.prototype in sync with those elements
// across tests that each install a fresh jsdom DOM (see profiles-report.test.js).
function installConstructorGlobals () {
  const w = (typeof window !== 'undefined' && window) || (global && global.window);
  if (!w) return;
  const names = ['Element', 'Node', 'Text', 'DocumentFragment', 'HTMLElement', 'Comment',
    'CharacterData', 'Range', 'MutationObserver', 'customElements', 'HTMLMediaElement',
    'HTMLVideoElement', 'HTMLAudioElement', 'HTMLIFrameElement', 'HTMLFormElement'];
  names.forEach(function (name) {
    if (w[name]) {
      try { global[name] = w[name]; } catch { /* non-configurable global */ }
    }
  });
}

module.exports = function mountSvelte (Component, props) {
  installConstructorGlobals();

  var svelteRoot = path.dirname(require.resolve('svelte/package.json'));

  // init_operations must run on the same internal module instance the compiled
  // component imports (svelte/internal/client), or get_first_child throws.
  require(path.join(svelteRoot, 'src/internal/client/dom/operations.js')).init_operations();

  var client = require(path.join(svelteRoot, 'src/index-client.js'));

  var container = document.createElement('div');
  var instance = client.mount(Component, { target: container, props: props || {} });
  var node = container.firstElementChild || container;
  // Match lib/report/svelte-mount.js so a presenter can push data into the
  // mounted instance through `.svelteInstance` (setStats/setBasal, etc.).
  node.svelteInstance = instance;
  return node;
};
