'use strict';

const express = require('express');

// The API v3 body reader for routes mounted outside lib/api3/index.js (the
// multitenant API): the same parser and the same client-error answers.
module.exports = function jsonParser () {
  return [express.json({ limit: 1048576 * 50 }), require('./jsonError')];
};
