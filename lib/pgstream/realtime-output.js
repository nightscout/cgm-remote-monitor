'use strict';
// Realtime reads no stored frame: it builds the frame from its own window
// (lib/server/realtime/window-read.js, contracts C2(5), C2(6)).
// The identity realtime's provisioned checkpoint row carries. The value is the
// one provisioned rows already hold (its kind string predates level delivery);
// realtime reads the row at tenant start and never writes it.
const KIND='realtime-output-delivery-v1';
function contractDigest(namespace,consumer){
 if(typeof namespace!=='string'||!/^[a-z][a-z0-9_]{0,62}$/.test(namespace)||namespace.startsWith('pg_')||['public','information_schema'].includes(namespace)||typeof consumer!=='string'||!/^realtime-[A-Za-z0-9_-]{1,112}$/.test(consumer))throw new TypeError('Explicit realtime checkpoint identity required');
 return require('node:crypto').createHash('sha256').update(JSON.stringify([KIND,namespace,consumer])).digest('hex');
}
module.exports={contractDigest,KIND};
