'use strict';
// Equal synthetic canonical work through one and three independent API storage
// pool instances. This measures SQL/lock-boundary cost, not process capacity.
const assert=require('node:assert/strict'),{performance}=require('node:perf_hooks'),pg=require('pg');
const scope=require('../lib/storage/tenant-scope');
const fixture=require('./fixtures/tenant-commit-clock-port'),{optInSuite}=require('./support/opt-in');
// record-identity-parity: activity _ids are ObjectIds; resend-match-declared-typed-key:
// entries are unique on (date, type), so each synthetic entry has its own date.
const {oid}=require('./support/object-id');
function queryKind (sql) {
  if (sql.startsWith('BEGIN')) return 'begin';
  if (sql === 'COMMIT') return 'commit';
  if (/tenant_write_clock.*FOR UPDATE/s.test(sql)) return 'clock-select-lock';
  if (/^UPDATE .*tenant_write_clock/s.test(sql)) {
    return sql.endsWith('RETURNING last_stamp') ? 'clock-reserve' : 'clock-update';
  }
  return 'other';
}
optInSuite(process.env.NS_TENANT_COMMIT_CLOCK_TEST==='1'&&!!process.env.NS_TEST_POSTGRES_ADMIN_URI,'disposable clock fixture')('API history lock cost at one and three pool instances',function(){
 this.timeout(30000);
 for(const replicas of [1,3])it('retains canonical outcomes while removing non-history clock work with '+replicas+' instance(s)',async()=>{
  const lab=fixture({replicas}),original=pg.Client.prototype.query;let capture=null;
  try{
   await lab.open();
   pg.Client.prototype.query=function(...args){
    const own=capture&&this.connectionParameters.user===lab.role,started=performance.now(),sql=typeof args[0]==='string'?args[0]:args[0].text;
    const result=original.apply(this,args);
    if(own&&result?.then)result.then(()=>capture?.push({pid:this.processID,kind:queryKind(sql),started,ended:performance.now()}),()=>{});
    return result;
   };
   const reports=[];
   for(const arm of ['history-only']){
    await lab.reset();const legacy=require('../lib/storage/postgres-collection-intent');
    const entries=require('../lib/storage/postgres-entries-intent');
    const clocks=lab.raw.map(raw=>require('../lib/storage/postgres-write-clock')(raw,lab.namespaces.clock));
    // Warm/observe actual backends before measuring the equal workload.
    for(const connection of lab.raw)await scope.withTenant(lab.A,()=>connection.query('SELECT 1'));
    const ports=clocks.map(connection=>({entries:entries({connection,table:lab.table,lean:lab.lean('entries')}),activity:legacy({connection,table:lab.namespaces.activity+'.activity',logical:'activity',source:'v1/internal'})}));
    capture=[];const start=performance.now();
    await Promise.all(Array.from({length:6},async(_,i)=>scope.withTenant(lab.A,async()=>{
     const port=ports[i%replicas];
     await port.entries.write({op:'create',docs:[{identifier:'synthetic-cost-'+i,type:'sgv',sgv:123,date:1793923200000+i*60000,utcOffset:0}]});
     await port.activity.write({op:'create',docs:[{_id:oid('activity-'+i),created_at:'2026-11-17T00:00:00.000Z',steps:i}]});
     await port.entries.write({op:'delete',form:'permanent',target:{identifier:'synthetic-cost-'+i}});
    })));
    const elapsedMs=performance.now()-start,observed=capture;capture=null;
    assert.equal((await lab.rows()).length,0);assert.equal((await lab.admin.query('SELECT count(*)::int AS n FROM "'+lab.namespaces.activity+'".activity')).rows[0].n,6);
    const counts = Object.fromEntries(['begin', 'commit', 'clock-select-lock', 'clock-reserve', 'clock-update', 'other']
      .map(kind => [kind, observed.filter(row => row.kind === kind).length]));
    const held = new Map(), holdMs = [], acquisitionMs = [];
    for (const row of observed.sort((a,b) => a.ended - b.ended)) {
      if (row.kind === 'clock-select-lock' || row.kind === 'clock-reserve') {
        held.set(row.pid, row.ended);
        acquisitionMs.push(row.ended - row.started);
      }
      if (row.kind === 'commit' && held.has(row.pid)) {
        holdMs.push(row.ended - held.get(row.pid));
        held.delete(row.pid);
      }
    }
    assert.equal(counts.begin,18);
    assert.equal(counts.commit,18);
    assert.equal(counts['clock-select-lock'],0);
    assert.equal(counts['clock-reserve'],6);
    // C4(6) as amended 2026-11-30: each physical delete stamps the clock once at its end.
    assert.equal(counts['clock-update'],6);
    assert.equal(holdMs.length,6);
    reports.push({arm,replicas,workload:{historyCreates:6,activityCreates:6,physicalDeletes:6},counts,elapsedMs,
      clockAcquisitionElapsedMs:acquisitionMs,lockAcquiredToCommitAckMs:holdMs});
   }
   console.log('API_SQL_COST '+JSON.stringify({scope:'same-process independent API storage pools; no capacity claim',layout:'lean',reports}));
  }finally{capture=null;pg.Client.prototype.query=original;await lab.close();}
 });
});
