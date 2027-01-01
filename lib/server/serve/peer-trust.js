'use strict';

// The deployment's one peer list (decision deployment-ingress-peer-list-trust):
// TRUST_PROXY, with the single-site rules of lib/server/client-ip.js, is the
// tenant resolver's trust predicate and realtime's origin trust in every
// multitenant role. A role with a public listener refuses to start without it
// (decisions deployment-ingress-peer-list-trust and failed-login-delay-core):
// the single-site compatibility default, which trusts every peer, is not
// available to a multitenant role.
//
//   required(source)  the trimmed TRUST_PROXY value; throws when it is unset,
//                     empty or invalid, or when TRUST_PROXY_CLIENT_HEADER is
//                     invalid with it (tenants read both from the deployment)
//   predicate(value)  request => true when the request's immediate peer is
//                     trusted by that value (the closest hop, as Express and
//                     client-ip.js count hops)
const { trustFor } = require('../client-ip');

const MISSING = 'TRUST_PROXY is required for a multitenant role: set it to the addresses or CIDRs of the edge in front of this role'
  + ' (or false when nothing sits in front of it)';

function compile (value, clientHeader) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(MISSING);
  // trustFor is the only way to build a policy (client-ip.js); it throws on an invalid value.
  const trust = trustFor({ trustProxy: value.trim(), trustProxyClientHeader: clientHeader });
  if (trust.legacyForwardedHeaders) throw new TypeError(MISSING);
  return trust;
}

function required (source) {
  const value = source?.TRUST_PROXY;
  compile(value, source?.TRUST_PROXY_CLIENT_HEADER);
  return value.trim();
}

function predicate (value) {
  const trust = compile(value);
  return request => {
    const peer = request?.socket?.remoteAddress;
    return typeof peer === 'string' && peer !== '' && trust(peer, 0) === true;
  };
}

module.exports = { required, predicate, MISSING };
