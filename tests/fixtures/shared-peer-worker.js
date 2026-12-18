'use strict';

const {MongoClient} = require('mongodb');
const delaylist = require('../../lib/authorization/delaylist');
const enclave = require('../../lib/server/enclave')();

async function main () {
  const client = new MongoClient(process.env.CUSTOMCONNSTR_mongo);
  await client.connect();
  enclave.setApiKey('this is my long pass phrase');
  const env = {enclave, authentication_collections_prefix: 'auth_'
    , settings: {authFailDelay: 5000}};
  const list = delaylist(env, {store: {collection: name => client.db().collection(name)}});

  process.on('disconnect', () => { client.close().catch(() => {}); });
  process.on('message', async function handle (message) {
    try {
      const data = {peer: message.peer, ip: message.ip, api_secret: message.secret};
      const attempt = await list.sharedPeerAttempt(data);
      if (message.action === 'fail') await list.recordSharedPeerFailure(attempt);
      process.send({wait: Math.max(0, attempt.waitUntil - Date.now())});
    } catch (error) {
      process.send({error: error.message});
    }
  });
  process.send({ready: true});
}

main().catch(function failed (error) {
  if (process.send) process.send({error: error.message});
  process.exitCode = 1;
});
