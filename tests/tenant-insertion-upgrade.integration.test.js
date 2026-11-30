'use strict';
// Populated catalogue upgrade through the actual runner; synthetic data only.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {Client} = require('pg');
const {run} = require('../lib/migrations/postgres');
const {optInSuite} = require('./support/opt-in');
const A = '11111111-1111-4111-8111-111111111111';
const catalogues = {
  // Entries and treatments are lean-only and device status is sealed (C3(3)): there is no
  // document-layout upgrade to run for them; profile keeps the ordered successor.
  profile: require('../migrations/candidates/postgres-profile-socket-order-v1.json')
};
optInSuite(process.env.NS_TENANT_INSERTION_UPGRADE_TEST === '1' && !!process.env.NS_TEST_POSTGRES_ADMIN_URI,
  'NS_TENANT_INSERTION_UPGRADE_TEST=1 with disposable PostgreSQL')('clinical catalogue populated runner upgrade', function () {
  this.timeout(60000);
  const prefix = 'ordup_' + crypto.randomBytes(7).toString('hex'), schemas = [];
  const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
  let admin;
  const q = name => '"' + name + '"';
  before(async () => { admin = new Client({connectionString:uri,statement_timeout:10000}); await admin.connect(); });
  after(async () => {
    const errors = [];
    for (const namespace of schemas.reverse()) try { await admin.query('DROP SCHEMA '+q(namespace)+' CASCADE'); } catch (error) { errors.push(error); }
    if (admin) await admin.end();
    if (errors.length) throw new globalThis.AggregateError(errors, 'Owned upgrade cleanup refused');
  });
  for (const domain of ['profile']) for (const populated of [false,true]) {
    it('upgrades standard size-projected '+domain+' only when the ordering source is empty ('+populated+')',async()=>{
      const namespace=prefix+'_standard_'+domain+'_'+(populated?'full':'empty');schemas.push(namespace);
      const standard=require('../migrations/candidates/postgres-'+domain+'-v1.json');
      const options={direct:true,connectionString:uri,namespace,statementTimeoutMs:10000};
      await admin.query('CREATE SCHEMA '+q(namespace));await run('up',{...options,catalogue:standard});
      const table=q(namespace)+'.'+q(domain);
      if(populated)await admin.query('INSERT INTO '+table+'(tenant_id,id_kind,doc) VALUES($1,$2,$3)',[A,'string',{_id:'preserved',synthetic:true}]);
      const history=async()=>(await admin.query('SELECT name,checksum FROM '+q(namespace)+'.schema_migrations ORDER BY name')).rows;
      const before=await history();
      if(populated){
        await assert.rejects(run('up',{...options,catalogue:catalogues[domain]}),/socket_order_requires_empty|check constraint/);
        assert.deepEqual(await history(),before,'POPULATED_ORDERING_REFUSAL_RETAINS_LEDGER');
      }else{
        const upgraded=await run('up',{...options,catalogue:catalogues[domain]});
        assert.deepEqual(upgraded.done,catalogues[domain].migrations.filter(m=>!before.some(row=>row.name===m.name)).map(m=>m.name));
        assert.equal((await run('check',{...options,catalogue:catalogues[domain]})).current,true);
      }
    });
  }
});
