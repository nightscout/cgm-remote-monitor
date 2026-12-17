'use strict';

const { credential } = require('./http');
const fail = () => Object.assign(new Error('HUMAN_SESSION_REFUSED'), { code: 'HUMAN_SESSION_REFUSED' });

// Socket.IO's browser handshake supplies Origin. Cookie-authenticated streams
// require it; the shared HTTP boundary checks it against the configured origin.
// Direct-token headless sockets retain the Origin-less bearer contract.
function select (ctx, socket, message = {}, names = ['secret', 'token']) {
  const explicit = Object.hasOwn(message, 'humanToken');
  if (!ctx.humanSessions) { if (explicit) throw fail(); return null; }
  if (typeof ctx.humanSessions.accepts !== 'function') throw new TypeError('Configured human access selector required');
  const request = socket.request;
  const handshake = credential(request);
  if (explicit && (typeof message.humanToken !== 'string' || !message.humanToken || message.humanToken.length > 8192)) throw fail();
  const supplied = [...names, 'humanToken'].filter(name => message[name] !== undefined && message[name] !== null && message[name] !== '');
  // Cookies explicitly select the human plane. Their untrusted JWT metadata
  // never sends a failed human proof to a headless/legacy verifier instead.
  const fromHandshake = handshake && (handshake.cookie || ctx.humanSessions.accepts(handshake.token));
  const human = supplied.filter(name => name === 'humanToken' || ctx.humanSessions.accepts(message[name]));
  if (human.length > 1 || human.length && supplied.length > 1 || fromHandshake && supplied.some(name => message[name] !== handshake.token)) throw fail();
  const token = human.length ? message[human[0]] : fromHandshake ? handshake.token : null;
  if (!token) return null;
  if (handshake && handshake.token !== token) throw fail();
  if (handshake?.cookie && typeof request.headers.origin !== 'string') throw fail();
  return Object.freeze({ token, cookie: !!handshake?.cookie });
}

async function current (ctx, socket, selected) {
  if (!selected) throw fail();
  const original = socket.request;
  let request = original;
  if (!selected.cookie) {
    const headers = { ...original.headers, authorization: 'Bearer ' + selected.token };
    delete headers.cookie;
    request = { ...original, method: 'GET', headers,
      rawHeaders: [...(original.rawHeaders || []).reduce((pairs, value, index, all) => {
        if (index % 2 === 0 && !['authorization', 'cookie'].includes(value.toLowerCase())) pairs.push(value, all[index + 1]);
        return pairs;
      }, []), 'Authorization', 'Bearer ' + selected.token] };
  }
  const { actor } = await ctx.humanSessions.authenticate({ tenant: 'single', credential: selected.token,
    request, purpose: 'data', activity: false });
  return Object.freeze({ actor, read: actor.allows('api:*:read'),
    write: actor.allows('api:*:create,update,delete'),
    write_treatment: actor.allows('api:treatments:create,update,delete'), ack: actor.allows('notifications:*:ack') });
}

// Events to one human socket arrive in the order they were emitted: each
// event's authority check and emit wait for the previous event's, as the
// legacy room delivers synchronously. `allowed(access)` decides from the
// session's current authority; an event withheld because the session no
// longer authorizes it, or because the check failed, is logged.
const deliveries = new WeakMap();
function deliver (ctx, socket, selected, { event, allowed, emit, log = '' }) {
  const previous = deliveries.get(socket) || Promise.resolve();
  const next = previous.then(() => current(ctx, socket, selected)).then(access => {
    if (allowed(access)) emit();
    else console.warn(log + 'human session event withheld from socket', socket.id, event, 'not permitted');
  }, error => {
    console.warn(log + 'human session event withheld from socket', socket.id, event, error?.code || error?.message || error);
  });
  deliveries.set(socket, next);
  return next;
}

module.exports = { select, current, deliver };
