'use strict';

const c = require('./contract');
module.exports = function ackExecutor ({ writer } = {}) {
  if (typeof writer?.ack !== 'function') throw new TypeError('Alarm executor requires durable writer');
  return async function persistAlarmAck (operation) {
    if (operation?.source !== 'socket' || operation?.event !== 'ack' || !['/', '/alarm'].includes(operation?.namespace) ||
        !operation.actor || operation.actor.tenant !== operation.tenant) c.fail('ALARM_OPERATION_REFUSED');
    // The reply is single site's (lib/api3/alarmSocket.js): { success }, the
    // writer's decision after durable confirmation, never sent on failure.
    // Arguments single site would refuse are a refused ACK.
    try { c.args(operation.args); } catch { return [{ success: false }]; }
    const decision = await writer.ack(operation);
    return [{ success: decision?.accepted === true }];
  };
};
