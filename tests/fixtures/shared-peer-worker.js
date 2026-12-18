'use strict';

const {MongoClient} = require('mongodb');
const delaylist = require('../../lib/authorization/delaylist');
const enclave = require('../../lib/server/enclave')();

async function main () {
  const client = new MongoClient(process.env.CUSTOMCONNSTR_mongo);
  try {
    await client.connect();
    enclave.setApiKey('this is my long pass phrase');
    const env = {enclave, authentication_collections_prefix: 'auth_'
      , settings: {authFailDelay: 150}};
    const list = delaylist(env, {store: {collection: name => client.db().collection(name)}});
    const data = {peer: process.argv[3], ip: process.argv[4], api_secret: process.argv[5]};
    const attempt = await list.sharedPeerAttempt(data);
    if (process.argv[2] === 'fail') await list.recordSharedPeerFailure(attempt);
    process.stdout.write(JSON.stringify({wait: Math.max(0, attempt.waitUntil - Date.now())}) + '\n');
  } finally {
    await client.close();
  }
}

main().catch(function failed (error) {
  console.error(error);
  process.exitCode = 1;
});
