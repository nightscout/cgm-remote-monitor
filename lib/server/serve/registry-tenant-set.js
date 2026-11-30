'use strict';

// Registry discovery for background roles: demand admission (registry-demand.js)
// and the UUID helpers it shares. The polled full-roster set (open/create and its
// follow hooks) served only fixed-roster mode and is removed with it (R3, C7(5)).
const connect = require('../../storage/postgres-connection');
const registry = require('../../tenant-registry/postgres');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function predecessor (tenant) {
  const number=BigInt('0x'+tenant.replace(/-/g,''));if(!number)return null;
  const hex=(number-1n).toString(16).padStart(32,'0');return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}
async function openDemand ({ settings, connectionString, applicationName, ...options }) {
  const connection = await connect({ connectionString, max: 2, connectionTimeoutMillis: 5000, statement_timeout: 10000, application_name: applicationName });
  try {
    const store = registry.create({ connection, namespace: settings.namespace });
    return await require('./registry-demand')({ store, settings, ...options, close: () => connection.end() });
  } catch (error) {
    await connection.end();
    throw error;
  }
}
module.exports={openDemand,predecessor,UUID};
