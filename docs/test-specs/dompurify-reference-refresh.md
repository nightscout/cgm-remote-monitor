# DOMPurify reference refresh

## December 2026 review

The development dependency is now DOMPurify 3.5.1. The browser comparison
tests load that package directly. Nightscout's own sanitizer is unchanged.

### Interactive API documentation

Both `/api-docs/` and `/api3-docs/` load `swagger-ui-bundle.js` from
`swagger-ui-dist` 5.36.0. Its license file identifies an embedded DOMPurify
3.4.17. Updating the development dependency cannot patch that copy.

[GHSA-hrxw-jjj6-2g2j](https://github.com/advisories/GHSA-hrxw-jjj6-2g2j)
and [GHSA-qm7q-q8h9-jg8q](https://github.com/advisories/GHSA-qm7q-q8h9-jg8q)
concern the optional `SAFE_FOR_TEMPLATES` mode. In the served bundle the
option defaults to false. Swagger's sanitizer call does not enable it and
explicitly forbids `form` and `style` elements. Neither initializer enables
it. Keep template mode disabled and retain the bundled local schemas.

Recheck the served scripts and their sanitizer options when changing Swagger
or its configuration. Run `tests/dependency-swagger.test.js` for both schema
initializers and `tests/browser/swagger-docs.test.js` for rendering and
authenticated fixture requests. Move to a distribution that embeds the
patched sanitizer when available.

## Earlier 3.4.15 comparison

DOMPurify 3.4.15 replaces 3.4.14 in development dependencies. It remains an
independent browser sanitizer comparator; production uses the local sanitizer.
Only the root development range and DOMPurify lock record change. This does not
remove a runtime package or claim server-memory savings.

The upstream release hardens XML/form clobbering and attribute/subtree cleanup:
https://github.com/cure53/DOMPurify/releases/tag/3.4.15

The existing 316-case DOMPurify and differential sanitizer corpus passes on
Node 22/Chromium and Node 24/WebKit. An additional real-browser regression passes
an XML-derived form with a mixed-case event attribute and a named child that
shadows attribute removal through DOMPurify's actual DOM-node API. It requires
that the event attribute cannot survive. The expanded DOMPurify file has 16
passing cases on both combinations. Hosted Firefox and full current-head CI
remain merge requirements. No production sanitizer or UI behavior is changed.
