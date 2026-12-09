'use strict';
const assert=require('node:assert/strict'),oracle=require('./fixtures/realtime-preview/data-timestamps');
// record-identity-parity: the multitenant socket applies each collection's v1 _id rule, so the
// six-domain arm sends 24-hex ids; its entry is sent without one (AAPS legacy NSClient's shape).
const {hex}=require('./support/object-id');
// An EJSON round trip keeps ObjectId and Date values (structuredClone flattens an ObjectId).
const {EJSON}=require('mongodb').BSON;
const t=Date.UTC(2026,10,7,12),clone=value=>value===undefined?value:EJSON.parse(EJSON.stringify(value,{relaxed:false}),{relaxed:true});
// The created_at and duplicate arms use food (a generic, created_at-timed
// domain); entries are merged on resend and carry no created_at assertion.
function operation(){
  const producer={collection:'food',data:{_id:'synthetic-food',type:'sgv',sgv:123,nested:{created_at:'client-nested',srvModified:t-1000}}};
  const doc=(at)=>({...clone(producer.data),created_at:new Date(at).toISOString(),srvCreated:at,srvModified:at});
  const mongo=doc(t+1),pg=doc(t+101);
  return {logical:'food',producer,before:{mongoRaw:[],pgDocuments:[]},mongoRaw:[clone(mongo)],pgDocuments:[clone(pg)],
    expected:{outcome:'reply',args:[[clone(mongo)]]},actual:{outcome:'reply',args:[[clone(pg)]]},
    windows:{mongo:{startedAt:t,finishedAt:t+10},postgres:{startedAt:t+100,finishedAt:t+110}},
    clocks:{mongo:{kind:'mongo',observed:0,upper:0},postgres:{kind:'postgres',before:t+90,after:t+101}}};
}
function setPg(op,key,value){op.pgDocuments[0][key]=value;op.actual.args[0][0][key]=value;}
describe('six-domain socket timestamp/physical oracle',function(){
  it('allows only independently proved top-level generated clock differences',function(){oracle.compare(operation());});
  for(const kind of ['missing','invalid','outside'])it('rejects generated created_at '+kind,function(){
    const op=operation();if(kind==='missing'){delete op.pgDocuments[0].created_at;delete op.actual.args[0][0].created_at;}
    else setPg(op,'created_at',kind==='invalid'?'not-ISO':new Date(t-1).toISOString());
    assert.throws(()=>oracle.compare(op),/DATA_CREATED_AT|DATA_GENERATED_CREATED_AT/);
  });
  it('preserves explicit producer created_at and nested timestamp/BSON date types exactly',function(){
    const op=operation(),client='2001-01-01T00:00:00.000Z';op.producer.data.created_at=client;
    op.mongoRaw[0].created_at=client;op.expected.args[0][0].created_at=client;setPg(op,'created_at',client);oracle.compare(op);
    const wrong='2002-01-01T00:00:00.000Z';op.mongoRaw[0].created_at=wrong;op.expected.args[0][0].created_at=wrong;setPg(op,'created_at',wrong);
    assert.throws(()=>oracle.compare(op),/DATA_CLIENT_CREATED_AT/);op.mongoRaw[0].created_at=client;op.expected.args[0][0].created_at=client;setPg(op,'created_at',client);
    op.pgDocuments[0].nested.srvModified++;op.actual.args[0][0].nested.srvModified++;assert.throws(()=>oracle.compare(op),/DATA_CALLBACK_PARITY/);
    const typed=operation();typed.mongoRaw[0].nested.date=new Date(t);typed.expected.args[0][0].nested.date=new Date(t).toISOString();
    typed.pgDocuments[0].nested.date=new Date(t).toISOString();typed.actual.args[0][0].nested.date=new Date(t).toISOString();
    assert.throws(()=>oracle.compare(typed),/DATA_PHYSICAL_PARITY/);
  });
  it('validates server date allocation, order and exact reply-to-own-physical agreement',function(){
    for(const mutate of [op=>setPg(op,'srvCreated',NaN),op=>setPg(op,'srvCreated',t+102),
      op=>{setPg(op,'srvCreated',t+105);setPg(op,'srvModified',t+105);},op=>op.actual.args[0][0].srvModified++,
      op=>{op.mongoRaw[0].srvCreated=t+1000;op.mongoRaw[0].srvModified=t+1000;op.expected.args[0][0]={...op.mongoRaw[0]};}]){
      const op=operation();mutate(op);assert.throws(()=>oracle.compare(op),/DATA_SERVER_TIMESTAMP|DATA_PG_|DATA_REPLY_OWN|DATA_MONGO_/);
    }
  });
  it('carries generic duplicate state from a previously verified operation, acknowledging an empty array',function(){
    const first=operation(),previous=oracle.compare(first),next=operation();next.previous=previous;
    next.before={mongoRaw:clone(first.mongoRaw),pgDocuments:clone(first.pgDocuments)};next.mongoRaw=clone(first.mongoRaw);next.pgDocuments=clone(first.pgDocuments);
    next.expected={outcome:'reply',args:[[]]};next.actual={outcome:'reply',args:[[]]};
    next.windows={mongo:{startedAt:t+200,finishedAt:t+210},postgres:{startedAt:t+300,finishedAt:t+310}};
    next.clocks={mongo:previous.mongo.clock,postgres:{kind:'postgres',before:t+101,after:t+310}};oracle.compare(next);
    next.pgDocuments[0].created_at=new Date(t+301).toISOString();assert.throws(()=>oracle.compare(next),/DATA_DUPLICATE_PHYSICAL_UNCHANGED/);
  });
  it('merges an entries resend into its (date, type) holder: same _id, srvModified advances, date/sgv/type unchanged (entries-key-collision-replies)',function(){
    const entry=()=>{const op=operation();op.logical='entries';op.producer.collection='entries';
      for(const doc of [op.producer.data,...op.mongoRaw,...op.pgDocuments,op.expected.args[0][0],op.actual.args[0][0]])doc.date=t-5000;return op;};
    const first=entry(),previous=oracle.compare(first);
    const resend=(pgModified)=>{const next=entry();next.previous=previous;next.before={mongoRaw:clone(first.mongoRaw),pgDocuments:clone(first.pgDocuments)};
      const at={mongo:t+205,postgres:t+305};
      next.mongoRaw=[{...clone(first.mongoRaw[0]),created_at:new Date(at.mongo).toISOString(),srvModified:at.mongo}];
      next.pgDocuments=[{...clone(first.pgDocuments[0]),created_at:new Date(at.postgres).toISOString(),srvModified:pgModified}];
      next.expected={outcome:'reply',args:[[clone(next.mongoRaw[0])]]};next.actual={outcome:'reply',args:[[clone(next.pgDocuments[0])]]};
      next.windows={mongo:{startedAt:t+200,finishedAt:t+210},postgres:{startedAt:t+300,finishedAt:t+310}};
      next.clocks={mongo:previous.mongo.clock,postgres:{kind:'postgres',before:t+101,after:t+310}};return next;};
    oracle.compare(resend(t+305));
    // Red controls: a resend that does not advance srvModified, or changes the reading, is refused.
    assert.throws(()=>oracle.compare(resend(t+101)),/DATA_RESEND_SRVMODIFIED_ADVANCES/);
    const changed=resend(t+305);changed.pgDocuments[0].sgv=124;changed.actual.args[0][0].sgv=124;
    assert.throws(()=>oracle.compare(changed),/DATA_RESEND_KEY_AND_VALUE_UNCHANGED_sgv/);
  });
  it('activity keeps client server-looking fields instead of silently treating them as server clocks',function(){
    const op=operation();op.logical='activity';op.producer.collection='activity';op.producer.data.srvCreated=t-100;op.producer.data.srvModified='client-owned';
    for(const doc of [...op.mongoRaw,...op.pgDocuments,op.expected.args[0][0],op.actual.args[0][0]]){doc.srvCreated=t-100;doc.srvModified='client-owned';}
    oracle.compare(op);setPg(op,'srvCreated',t-99);assert.throws(()=>oracle.compare(op),/DATA_ACTIVITY_CLIENT_TIMESTAMP/);
  });
  it('replays captured JSON with explicit Date/ObjectId paths and rejects altered clock-chain/type evidence',function(){
    const op=operation();op.pgRaw=op.pgDocuments.map(doc=>({id_kind:'string',doc}));
    const row=oracle.capture(op),state=oracle.initialState();oracle.replay(JSON.parse(JSON.stringify(row)),state);
    const bad=clone(row);bad.clocks.mongo.upper++;assert.throws(()=>oracle.replay(bad,oracle.initialState()),/CLOCK_CHAIN/);
    const {ObjectId}=require('mongodb'),value=[{_id:new ObjectId('0123456789abcdef01234567'),date:new Date(t),ordinary:{date:'ordinary-data'}}];
    const tags=oracle.types(value),restored=oracle.restore(JSON.parse(JSON.stringify(value)),tags);
    assert(restored[0]._id instanceof ObjectId);assert(restored[0].date instanceof Date);assert.deepEqual(restored[0].ordinary,{date:'ordinary-data'});
    const changed=JSON.parse(JSON.stringify(value));changed[0].date='2001-01-01T00:00:00.000Z';assert.throws(()=>oracle.restore(changed,tags),/TYPE_VALUE/);
  });
  it('characterizes the six actual handler/write-intent timestamp paths, first write for each and the retry where a client resends, with constrained storage/allocator protocols (not native DB)',async function(){
    const scope=require('../lib/storage/tenant-scope'),srv=require('../lib/server/srv-dates'),old=scope.getTenancyMode(),A='11111111-1111-4111-8111-111111111111';
    const recording=require('./fixtures/socket-forwarding/recording-context');
    // Both sides are written with the PostgreSQL backend's rules, as the multi tenancy mode selected them before the rules were the backend's.
    const contexts=[0,1].map(()=>{const f=recording.context();f.ctx.storagePorts=recording.withRules(f.ctx.storagePorts,require('../lib/storage/postgres-write-rules'));
      for(const store of Object.values(f.collections)){const insert=store.insertOne;store.insertOne=function(doc,...args){
        if(store.documents.some(row=>row._id===doc._id))throw Object.assign(new Error('synthetic unique constraint'),{code:11000});return insert.call(this,doc,...args);
      };}return {f,allocator:{active:true,tenant:A,floor:0,next(at){this.floor=Math.max(at,this.floor+1);return this.floor;}}};});
    const now=Date.now(),time=new Date(now).toISOString(),docs={entries:{type:'sgv',sgv:123,date:now},
      treatments:{_id:hex('treatment'),eventType:'Note',created_at:time,notes:'synthetic'},devicestatus:{_id:hex('status'),device:'synthetic',created_at:time},
      profile:{_id:hex('profile'),NSCLIENT_ID:'synthetic-profile',startDate:time,defaultProfile:'Synthetic',store:{Synthetic:{dia:3}}},
      food:{_id:hex('food'),name:'synthetic',carbs:10},activity:{_id:hex('activity'),type:'activity',created_at:time,duration:10}};
    const wireCall=require('./fixtures/realtime-preview/wire-call'),codec=require('./fixtures/realtime-preview/wire-response');let mongoClock={kind:'mongo',upper:0,observed:0};const replayState=oracle.initialState();
    try{scope.setTenancyMode('multi');
      for(const logical of Object.keys(docs)){let previous;
        // A same-_id socket resend is a client path only for entries, treatments and device status;
        // profile, food and activity are written once here (client-corpus-reference: a client that
        // knows the _id uses dbUpdate, and AAPS <= 3.2 dbAdd sends no _id).
        for(const attempt of (['profile','food','activity'].includes(logical)?[1]:[1,2])){
          const producer={collection:logical,data:clone(docs[logical])},before={mongoRaw:clone(contexts[0].f.collections[logical].documents),pgDocuments:clone(contexts[1].f.collections[logical].documents)},calls=[];
          const beforeFloor=contexts[1].allocator.floor;
          for(const context of contexts){const handlers=require('../lib/server/socket-write-handlers').createHandlers({env:context.f.env,ctx:context.f.ctx,authorizationFor:()=>({read:true,write:true,write_treatment:true})});
            const call=await scope.withTenant(A,()=>srv.withAllocator(context.allocator,()=>wireCall(producer,sent=>new Promise(resolve=>handlers.dbAdd(sent,value=>resolve({outcome:'reply',args:codec.encode([value])}))))));
            assert(call.producerUnchanged);calls.push(call);
          }
          const op={logical,producer,before,previous,expected:calls[0].result,actual:calls[1].result,windows:{mongo:calls[0].window,postgres:calls[1].window},
            clocks:{mongo:mongoClock,postgres:{kind:'postgres',before:beforeFloor,after:contexts[1].allocator.floor}},
            mongoRaw:clone(contexts[0].f.collections[logical].documents),pgDocuments:clone(contexts[1].f.collections[logical].documents)};
          previous=oracle.replay(oracle.capture({...op,pgRaw:contexts[1].f.collections[logical].documents.map(doc=>({id_kind:doc._id?._bsontype==='ObjectId'?'objectid':'string',doc:JSON.parse(JSON.stringify(doc))}))}),replayState);mongoClock=previous.mongo.clock;
          assert.equal(op.mongoRaw.length,1,logical+'/'+attempt+' actual source protocol stores once');
        }
      }
    }finally{contexts.forEach(c=>c.f.ctx.bus.emit('teardown'));scope.setTenancyMode(old);}
  });
});
