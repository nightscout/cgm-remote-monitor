'use strict';

/*
 * `authorization.resolve` without a client address grants nothing. A caller
 * that awaits it and passes no callback gets the same empty permission set a
 * callback gets, instead of a TypeError.
 */

require('should');
const withPorts = require('./fixtures/storage-ports');

describe('authorization.resolve without a client address', function () {

  function build () {
    const env = require('../lib/server/env')();
    return require('../lib/authorization')(env, withPorts({
      store: { collection () { return {}; } }, language: { translate: text => text }
    }));
  }

  it('answers no permissions to an awaiting caller with no callback', async function () {
    const result = await build().resolve({ api_secret: 'any value' });
    result.should.eql({ shiros: [] });
  });

  it('still answers a callback once, with no error', async function () {
    const calls = [];
    const result = await build().resolve({ token: 'any value' }, function (err, value) { calls.push([err, value]); });
    calls.should.eql([[null, { shiros: [] }]]);
    result.should.eql({ shiros: [] });
  });
});
