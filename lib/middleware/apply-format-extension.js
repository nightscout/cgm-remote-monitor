'use strict';

// Express has already identified the path. Remove only its format suffix,
// preserving the original query bytes and any absolute-form URL prefix.
module.exports = function applyFormatExtension (req, type, suffixLength) {
  req.extToAccept = { url: req.url, accept: req.headers.accept };
  req.headers.accept = type;
  const delimiter = req.url.search(/[?#]/);
  const end = delimiter === -1 ? req.url.length : delimiter;
  req.url = req.url.slice(0, end - suffixLength) + req.url.slice(end);
};
