'use strict';

require('should');
const jwt = require('jsonwebtoken');

describe('enclave.verifyJWTWithReason', function () {
  const KEY = 'enclave-test-jwt-key';
  let enclave;

  beforeEach(function () {
    enclave = require('../lib/server/enclave')();
    enclave.setJWTKey(KEY);
  });

  it('returns the payload of a valid token', function () {
    const result = enclave.verifyJWTWithReason(enclave.signJWT({ accessToken: 'a' }));
    result.payload.accessToken.should.equal('a');
    (result.reason === null).should.be.true();
  });

  it('reports a server-signed token whose exp has passed as expired', function () {
    const result = enclave.verifyJWTWithReason(enclave.signJWT({ accessToken: 'a' }, -10));
    (result.payload === null).should.be.true();
    result.reason.should.equal('expired');
  });

  it('reports every other failure as invalid, even when exp has passed', function () {
    const now = Math.floor(Date.now() / 1000);
    const tokens = {
      'missing': undefined,
      'malformed': 'not-a-jwt',
      'expired, signed with another key': jwt.sign({ accessToken: 'a' }, 'another key', { expiresIn: -10 }),
      'expired, unsigned': jwt.sign({ accessToken: 'a', exp: now - 10 }, null, { algorithm: 'none' }),
      'expired and not active yet': jwt.sign({ accessToken: 'a', nbf: now + 60, exp: now - 10 }, KEY),
      'non-numeric exp': jwt.sign(JSON.stringify({ accessToken: 'a', exp: 'soon' }), KEY)
    };

    Object.keys(tokens).forEach(function (name) {
      const result = enclave.verifyJWTWithReason(tokens[name]);
      (result.payload === null).should.be.true(name);
      result.reason.should.equal('invalid', name);
    });
  });
});
