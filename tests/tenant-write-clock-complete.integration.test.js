'use strict';
// Native commit intake replaces mutation clock seals. These controls exercise
// only the API's required history boundary and its deliberate exclusions.
const assert = require('node:assert/strict');
const scope = require('../lib/storage/tenant-scope');
const createV3 = require('../lib/storage/postgres-entries-intent');
const createLegacy = require('../lib/storage/postgres-collection-intent');
const createLab = require('./fixtures/tenant-commit-clock-port');
const { optInSuite } = require('./support/opt-in');
// record-identity-parity: activity refuses a non-ObjectId _id.
const { oid } = require('./support/object-id');
const { EventEmitter } = require('node:events');
const intent = require('../lib/storage/write-intent');
optInSuite(process.env.NS_TENANT_COMMIT_CLOCK_TEST === '1' && !!process.env.NS_TEST_POSTGRES_ADMIN_URI,
  'NS_TENANT_COMMIT_CLOCK_TEST=1 with disposable NS_TEST_POSTGRES_ADMIN_URI')(
  'API history lock scope on actual PostgreSQL', function () {
    this.timeout(30000);
    const lab=createLab(); before(()=>lab.open()); beforeEach(()=>lab.reset()); after(()=>lab.close());
    const entry = id => ({identifier:id,type:'sgv',sgv:123,date:1793923200000,utcOffset:0});
    const write = (port, operation) => scope.withTenant(lab.A,()=>port.write(operation));
    // C4(6) as amended 2026-11-30: an activity write still takes no clock lock;
    // a physical removal from a display-window domain stamps the clock once at
    // its end (both stamps, one value), so realtime's tail read sees it.
    const pair = async tenant => (await lab.admin.query(`SELECT last_stamp::text AS s, last_delete_stamp::text AS d FROM "${lab.namespaces.clock}".tenant_write_clock WHERE tenant_id=$1`, [tenant])).rows[0];
    it('activity writes commit and publish without the held history lock', async function() {
      const events=[], bus=new EventEmitter(); bus.on(intent.INTENT_EVENT,event=>events.push(event));
      const before=await pair(lab.A);
      let release,held; const ready=new Promise(r=>held=r),barrier=new Promise(r=>release=r);
      const holding=scope.withTenant(lab.A,()=>lab.clocks[0].transaction(async()=>{held();await barrier;}));
      try {
        await ready;
        const activity=createLegacy({connection:lab.clocks[1],table:lab.namespaces.activity+'.activity',logical:'activity',source:'v1/internal',bus});
        await write(activity,{op:'create',docs:[{_id:oid('synthetic-activity'),created_at:'2026-11-17T00:00:00.000Z',steps:5}]});
        assert.deepEqual(await pair(lab.A),before,'an activity write issues no cursor and no delete stamp');
        assert.equal(events.length,1,'the canonical effect publishes after commit');
        assert(events.every(event=>event.stamp===null));
      } finally {release();await holding;}
    });
    it('a permanent delete stamps the clock pair once at its end; a delete that matched nothing does not', async function() {
      const events=[], bus=new EventEmitter(); bus.on(intent.INTENT_EVENT,event=>events.push(event));
      const entries=createV3({connection:lab.clocks[1],table:lab.table,lean:lab.lean('entries'),bus});
      await write(entries,{op:'create',docs:[entry('removed')]});
      const before=await pair(lab.A); events.length=0;
      await write(entries,{op:'delete',form:'permanent',target:{identifier:'removed'}});
      const after=await pair(lab.A);
      assert.equal((await lab.rows()).length,0);
      assert.ok(BigInt(after.s)>BigInt(before.s),'last_stamp moves');
      assert.equal(after.d,after.s,'last_delete_stamp moves with it');
      assert.equal(events.length,1); assert.equal(events[0].stamp,null,'no row carries the delete stamp');
      await write(entries,{op:'delete',form:'permanent',target:{identifier:'never-stored'}}).catch(()=>{});
      assert.deepEqual(await pair(lab.A),after,'a delete that removed no row stamps nothing');
    });
    it('rolled-back non-history writes publish no events and retain stored rows',async function(){
      const bus=new EventEmitter(),events=[]; bus.on(intent.INTENT_EVENT,event=>events.push(event));
      const base=lab.clocks[0], broken={...base,transaction:async(fn,options)=>{
        const connection=lab.raw[0]; return connection.transaction(async()=>{await fn();throw Error('synthetic rollback');});
      }};
      const port=createLegacy({connection:broken,table:lab.namespaces.activity+'.activity',logical:'activity',source:'v1/internal',bus});
      await assert.rejects(write(port,{op:'create',docs:[{_id:oid('rolled-back'),created_at:'2026-11-17T00:00:00.000Z',steps:7}]}),/synthetic rollback/);
      assert.deepEqual(events,[]); assert.equal((await lab.admin.query('SELECT count(*)::int AS n FROM "'+lab.namespaces.activity+'".activity')).rows[0].n,0);
    });
  });
