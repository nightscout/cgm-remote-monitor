'use strict';

// A cloud probe must not need credentials or return any site data. Share
// concurrent checks and bound work to one ping per second per listener.
module.exports = function readiness (ctx, now = Date.now) {
  let checking;
  let checked;
  let validUntil = 0;
  let healthy = false;

  function ping (db) {
    if (checking) return checking;
    if (db === checked && now() < validUntil) return healthy;
    checking = Promise.resolve()
      .then(() => db.command({ping: 1}, {timeoutMS: 1000}))
      .then(reply => reply?.ok === 1, () => false)
      .then(ok => {
        checked = db;
        healthy = ok;
        validUntil = now() + 1000;
        checking = null;
        return ok;
      });
    return checking;
  }

  return async function probe (req, res) {
    const db = ctx.store?.db;
    const ok = !ctx.bootErrors?.length && db && await ping(db) &&
      ctx.store?.db === checked && !ctx.bootErrors?.length;
    res.set('Cache-Control', 'no-store').status(ok ? 200 : 503).json({status: ok ? 'ok' : 'unhealthy'});
  };
};
