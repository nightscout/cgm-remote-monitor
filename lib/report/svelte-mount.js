'use strict';

// Mounts a compiled Svelte 5 component into a detached container and
// returns that container, so plug-in html() functions can keep returning
// something jQuery's .append() accepts (REPORTS-concept_DE.md, Abschnitt 9.1/9.6).
// The component instance is exposed on the returned node (`.svelteInstance`) so
// a presenter can push data into the view later, e.g. via exported set*() methods.
module.exports = function mountSvelte (Component, props) {
  const svelte = require('svelte');
  const container = document.createElement('div');
  const instance = svelte.mount(Component, {target: container, props: props || {}});
  const node = container.firstElementChild || container;
  node.svelteInstance = instance;
  return node;
};
