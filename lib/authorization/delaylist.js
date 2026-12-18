'use strict';

const crypto = require('node:crypto');
const { trustFor } = require('../server/client-ip');

// How long an expired entry is kept before the sweep drops it.
const FAIL_AGE = 60000;
const SWEEP_INTERVAL = 30000;

// The list is in memory and is fed by unauthenticated callers, so each
// namespace is bounded. The namespaces are bounded separately on purpose:
// credential keys are the ones an attacker can mint at will, and evicting them
// must never be able to push an address key -- the entry that is actually
// throttling that attacker -- out of the list.
const MAX_ADDRESS_ENTRIES = 10000;
const MAX_CREDENTIAL_ENTRIES = 10000;
// Many unrelated clients can share one ingress. Never queue the ordinary
// multi-second penalties against that ingress.
const MAX_PEER_WAIT_MS = 250;

// Entries are keyed by a digest under a per-process salt. The list outlives any
// single request, and a map whose keys are the secrets people just tried is not
// something this process should be holding.
const KEY_SALT = crypto.randomBytes(32);

function derive (namespace, value) {
  const digest = crypto.createHash('sha256')
    .update(KEY_SALT)
    .update(String(value))
    .digest('hex');
  return namespace + ':' + digest.slice(0, 32);
}

function makeBucket (limit, expiryOf = value => value) {
  const entries = new Map();

  return {
    get: function get (key) {
      return entries.get(key);
    }
    , set: function set (key, expiry) {
      entries.set(key, expiry);
      while (entries.size > limit) {
        const oldest = entries.keys().next();
        if (oldest.done) { break; }
        entries.delete(oldest.value);
      }
    }
    , remove: function remove (key) {
      entries.delete(key);
    }
    , sweep: function sweep (now) {
      for (const [key, entry] of entries) {
        if (now > expiryOf(entry) + FAIL_AGE) {
          entries.delete(key);
        }
      }
    }
    , size: function size () {
      return entries.size;
    }
  };
}

function trustsForwardedHeaders (env) {
  return Boolean(trustFor(env).legacyForwardedHeaders);
}

// The warning logged when the throttle can be walked past by a caller, or null
// when a trust boundary is configured.
function bootMessage (env) {
  if (trustFor(env).trustsEveryHop) {
    return 'SECURITY: failed-authentication throttling is keyed on the client address, '
      + 'and TRUST_PROXY=true trusts every proxy hop, so that address is the left-most '
      + 'X-Forwarded-For entry. It is only as trustworthy as the outermost proxy: that '
      + 'proxy must replace any X-Forwarded-For header the client sent, not add to it. '
      + 'If it adds to it, the address is whatever the caller sent, and this delay does '
      + 'NOT protect against guessing passwords or tokens; set TRUST_PROXY to the number '
      + 'of proxies in front of Nightscout, or to their IP address(es) or CIDR range(s), '
      + 'instead.';
  }
  if (!trustsForwardedHeaders(env)) { return null; }
  return 'SECURITY: TRUST_PROXY is not set. Forwarded client addresses are unverified. '
    + 'A short shared delay can slow repeated sign-in failures, but cannot enforce '
    + 'a per-client limit. Set TRUST_PROXY to match your proxy topology or to false '
    + 'for direct connections. Rate-limit sign-ins at the edge.';
}

function configuredMessage (env) {
  const trust = trustFor(env);
  const hops = trust.trustedHops;
  const header = String(env.trustProxyClientHeader || '').trim();
  const fromHeader = header
    ? ' From a trusted proxy, a single address in the ' + header + ' header is used first.'
    : '';
  if (hops) {
    return 'Failed-authentication throttling is keyed on the client address as '
      + 'resolved through TRUST_PROXY=' + hops + ': the X-Forwarded-For entry added '
      + 'by the proxy ' + hops + (hops === 1 ? ' hop' : ' hops') + ' from Nightscout.' + fromHeader;
  }
  if (trust.trustsPrivate) {
    return 'Failed-authentication throttling is keyed on the client address as '
      + 'resolved through TRUST_PROXY=' + (String(env.trustProxy || '').trim()
        || 'private (implied by TRUST_PROXY_CLIENT_HEADER)') + ': proxies on loopback '
      + 'and private networks are trusted, and the address is the right-most X-Forwarded-For '
      + 'entry outside them. Every host on those networks can act as a proxy.' + fromHeader;
  }
  return 'Failed-authentication throttling is keyed on the client address as '
    + 'resolved through TRUST_PROXY=' + String(env.trustProxy).trim() + '.' + fromHeader;
}

function init (env, ctx) {

  const delayList = {};

  const DELAY_ON_FAIL = env?.settings?.authFailDelay ?? 5000;

  const warning = bootMessage(env);
  if (warning) { console.warn(warning); }
  else { console.info(configuredMessage(env)); }

  const buckets = {
    addr: makeBucket(MAX_ADDRESS_ENTRIES)
    , cred: makeBucket(MAX_CREDENTIAL_ENTRIES)
  };

  // With no explicit trust boundary, use a separate, process-local window
  // for each transport peer. Keep it independent of address/credential
  // eviction and of successful sign-ins from other users on the same proxy.
  const peers = trustsForwardedHeaders(env) && DELAY_ON_FAIL > 0
    ? makeBucket(MAX_ADDRESS_ENTRIES, function expiryOfPeer (entry) { return entry.until; }) : null;
  const sharedPeers = peers ? require('./shared-peer-delay')(env, ctx, DELAY_ON_FAIL) : null;
  let sharedWarningAt = 0;

  // A database problem must not prevent sign-in or discard the existing
  // process-local protection. Avoid logging addresses or credentials.
  async function shared (action, value) {
    if (!sharedPeers) return null;
    try { return await sharedPeers[action](value); }
    catch {
      const now = Date.now();
      if (now - sharedWarningAt > FAIL_AGE) {
        sharedWarningAt = now;
        console.warn('Shared failed-authentication delay unavailable; using the local delay');
      }
      return null;
    }
  }

  delayList.sharedPeerAttempt = data => shared('attempt', data);
  delayList.recordSharedPeerFailure = attempt => attempt && shared('failure', attempt);

  delayList.peerAttempt = function peerAttempt (data, keys) {
    if (!peers || !data.peer || keys.length !== 2) return null;
    const key = derive('peer', data.peer);
    const [address, credential] = keys;
    return { key, address, credential, waitUntil: peers.get(key)?.waitUntil || 0 };
  };

  delayList.recordPeerFailure = function recordPeerFailure (attempt) {
    const now = Date.now();
    const { key, address, credential } = attempt;
    const previous = peers.get(key);
    // Require failures from distinct apparent clients with different
    // credentials. A single stale uploader should only incur its own delay.
    const active = previous && previous.until > now && (previous.waitUntil ||
      (previous.address !== address && previous.credential !== credential));
    peers.set(key, {
      address, credential, until: now + DELAY_ON_FAIL
      , waitUntil: active ? now + Math.min(DELAY_ON_FAIL, MAX_PEER_WAIT_MS) : 0
    });
  };

  function bucketFor (key) {
    return buckets[String(key).split(':')[0]];
  }

  function keyList (keys) {
    if (!keys) { return []; }
    return (Array.isArray(keys) ? keys : [keys]).filter(key => bucketFor(key));
  }

  /**
   * The keys a failed authentication is counted under.
   *
   * The address key retains the site's existing client address policy.
   * The credential is keyed as well, so that guessing at one secret from many
   * addresses is slowed too, and so that a misconfigured uploader is throttled
   * for its own bad credential wherever it connects from. It cannot replace the
   * address key: a brute force varies the credential by definition, so a counter
   * keyed only on the credential is fresh on every guess.
   *
   * @param {*} data resolve() data: `ip`, and `api_secret` or `token`
   * @returns {Array<string>} keys, possibly empty
   */
  delayList.keysFor = function keysFor (data) {
    const keys = [];
    if (!data) { return keys; }

    if (data.ip) { keys.push(derive('addr', data.ip)); }

    // A value that is not a string is not a credential anyone can guess, and
    // turning an object into a key could throw; the address key still counts it.
    const credential = data.api_secret || data.token;
    if (typeof credential === 'string' && credential) { keys.push(derive('cred', credential)); }

    return keys;
  };

  delayList.addFailedRequest = function addFailedRequest (keys) {
    const now = Date.now();
    keyList(keys).forEach(function each (key) {
      const bucket = bucketFor(key);
      const entry = bucket.get(key);
      const from = (entry && entry > now) ? entry : now;
      bucket.set(key, from + DELAY_ON_FAIL);
    });
  };

  delayList.shouldDelayRequest = function shouldDelayRequest (keys) {
    const now = Date.now();
    let delay = 0;

    keyList(keys).forEach(function each (key) {
      const entry = bucketFor(key).get(key);
      if (entry && entry - now > delay) {
        delay = entry - now;
      }
    });

    return delay > 0 ? delay : false;
  };

  delayList.requestSucceeded = function requestSucceeded (keys) {
    keyList(keys).forEach(function each (key) {
      bucketFor(key).remove(key);
    });
  };

  // Clear items older than a minute. This was a setTimeout, so it ran once and
  // then never again; the bounds above are what keeps the list finite, but a
  // sweep that only happens once leaves stale entries for the life of the
  // process, so it is an interval now. Unreferenced, so it cannot hold the
  // process open on shutdown or at the end of a test run.

  const sweep = setInterval(function clearList () {
    const now = Date.now();
    if (peers) peers.sweep(now);
    buckets.addr.sweep(now);
    buckets.cred.sweep(now);
  }, SWEEP_INTERVAL);

  if (sweep.unref) { sweep.unref(); }

  return delayList;
}

module.exports = init;
// Exposed for tests/authdelay.test.js, which checks what the message claims.
module.exports.bootMessage = bootMessage;
