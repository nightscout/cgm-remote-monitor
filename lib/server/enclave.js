'use strict;'

const path = require('path');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const fs = require('fs');

// this is a class for holding potentially sensitive data in the app
// the class also implement functions to use the data, so the data is not shared outside the class

const init = function init (signingKeyFile) {

  const enclave = {};
  const secrets = {};
  const apiKey = Symbol('api-secret');
  const apiKeySHA1 = Symbol('api-secretSHA1');
  const apiKeySHA512 = Symbol('api-secretSHA512');
  const jwtKey = Symbol('jwtkey');
  let apiKeySet = false;

  function readSigningKey () {
    const configured = signingKeyFile !== undefined;
    const file = configured ? signingKeyFile : path.resolve(__dirname, '../../node_modules/.cache/_ns_cache/randomString');
    let key;
    try {
      key = fs.readFileSync(file, 'utf8').trim();
    } catch (error) {
      if (!configured) {
        if (error.code !== 'ENOENT') throw error;
        console.error('Key file ', file, 'not found');
        return null;
      }
      // Keep filesystem details out of the startup error for a secret mount.
    }
    if (configured && (!key || Buffer.byteLength(key) < 32)) {
      throw new Error('JWT_SIGNING_KEY_FILE must point to a readable signing key of at least 32 bytes');
    }
    return key;
  }

  secrets[jwtKey] = readSigningKey();

  function genHash(data, algorihtm) {
    const hash = crypto.createHash(algorihtm);
    data = hash.update(data, 'utf-8');
    return data.digest('hex').toLowerCase();
  }

  enclave.setApiKey = function setApiKey (keyValue) {
    if (keyValue.length < 12) return;
    apiKeySet = true;
    secrets[apiKey] = keyValue;
    secrets[apiKeySHA1] = genHash(keyValue,'sha1');
    secrets[apiKeySHA512] = genHash(keyValue,'sha512');
  }

  enclave.isApiKeySet = function isApiKeySet () {
    return apiKeySet;
  }

  enclave.isApiKey = function isApiKey (keyValue) {
    if (typeof keyValue !== 'string') return false;
    return keyValue.toLowerCase() == secrets[apiKeySHA1] || keyValue == secrets[apiKeySHA512];
  }

  enclave.setJWTKey = function setJWTKey (keyValue) {
    secrets[jwtKey] = keyValue;
  }

  enclave.signJWT = function signJWT(token, lifetime) {
    const lt = lifetime ? lifetime : '8h';
    return jwt.sign(token, secrets[jwtKey], { expiresIn: lt });
  }

  enclave.verifyJWT = function verifyJWT(tokenString) {
    return enclave.verifyJWTWithReason(tokenString).payload;
  }

  // Like verifyJWT, but also says why a token was refused:
  //   { payload, reason: null }       the token is valid
  //   { payload: null, reason: 'expired' }
  //       only jsonwebtoken's 'jwt expired' error: the token is well formed,
  //       carries this server's signature, is already active (nbf), and its
  //       exp time has passed. jsonwebtoken checks all of these before exp.
  //   { payload: null, reason: 'invalid' }
  //       every other failure: missing or malformed token, wrong signature or
  //       algorithm, not active yet, bad exp or nbf value.
  enclave.verifyJWTWithReason = function verifyJWTWithReason(tokenString) {
    try {
      return { payload: jwt.verify(tokenString, secrets[jwtKey]), reason: null };
    } catch (err) {
      const expired = err instanceof jwt.TokenExpiredError && err.message === 'jwt expired';
      return { payload: null, reason: expired ? 'expired' : 'invalid' };
    }
  }

  enclave.getSubjectHash = function getSubjectHash(id) {
    var shasum = crypto.createHash('sha1');
    shasum.update(secrets[apiKeySHA1]);
    shasum.update(id);
    return shasum.digest('hex').toLowerCase();
  }

  return enclave;
}

module.exports = init;
