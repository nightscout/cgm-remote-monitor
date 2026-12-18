'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
// The plan's native executor is deleted with the retired pgstream lab
// (decisions deployment-signing-secret, architecture-justified-removal).
const plan=require('./fixtures/realtime-preview/bootstrap-plan');
const sourceDir=path.resolve(__dirname,'..');
function bounds(){return {timeoutMs:1000,recoveryIntervalMs:100,timeIntervalMs:100,pollIntervalMs:100,retryIntervalMs:100,retryDelayMs:10,
  attemptTimeoutMs:2000,maxRows:100,maxBytes:100000,pageSize:10,maxMessageBytes:30000,maxPayloadBytes:10000,maxConnections:2,maxInflight:2,
  snoozeMs:1000,settleMs:100,observationMs:100,credentialLifetimeSeconds:3600};}
describe('parent-owned realtime bootstrap source contract',function(){
  let dir,input;
  beforeEach(function(){dir=fs.mkdtempSync(path.join(os.tmpdir(),'rt-b-'));fs.chmodSync(dir,0o700);
    const pins=require('./fixtures/realtime-preview/early').plan.pins;
    const resource=(kind,port,database)=>({kind,host:'127.0.0.1',port,database,containerId:'synthetic-owned-'+kind,image:pins[kind],labelKey:'synthetic-owner',labelValue:'synthetic-phase',mounts:[]});
    input={sourceDir,captureDir:dir,onObservation(){},env:{NS_TEST_POSTGRES_ADMIN_URI:'postgres://synthetic-admin:synthetic@127.0.0.1:15432/bootstrap_test',
      CUSTOMCONNSTR_mongo:'mongodb://127.0.0.1:27017/synthetic',NS_RT_BOOTSTRAP_VAULT_ADDRESS:'http://127.0.0.1:18200',NS_RT_BOOTSTRAP_VAULT_ROOT_TOKEN:'synthetic-vault-root',
      NS_RT_BOOTSTRAP_OPTIONS_JSON:JSON.stringify(bounds()),NS_RT_BOOTSTRAP_UI_JSON:JSON.stringify({bundleDirectory:'/tmp/synthetic-bundle',expectedBundleSha256:'0'.repeat(64),settings:{units:'mg/dl'}})},
      resources:[resource('postgres',15432,'bootstrap_test'),resource('mongo',27017),resource('vault',18200),{kind:'private-directory',path:dir,mode:0o700,ownerUid:process.getuid()}]};});
  afterEach(function(){fs.rmSync(dir,{recursive:true,force:true});});
  it('parses the parent-owned input bounds',function(){
    assert.equal(plan.parse(input).options.maxRows,100);
  });
  it('refuses resource endpoint image ownership bounds and directory mismatches instead of discovering replacement services',function(){
    for(const mutate of [x=>x.resources[0].port++,x=>x.resources[0].image='postgres:latest',x=>x.resources[0].database='other_test',
      x=>x.resources.push({...x.resources[0]}),x=>x.resources[1].host='192.0.2.1',x=>delete x.env.NS_RT_BOOTSTRAP_VAULT_ROOT_TOKEN,
      x=>x.resources[3].ownerUid++,x=>x.env.NS_RT_BOOTSTRAP_OPTIONS_JSON='{}',x=>x.env.NS_RT_BOOTSTRAP_UI_JSON='{}']) {
      const changed={...input,env:{...input.env},resources:structuredClone(input.resources)};mutate(changed);assert.throws(()=>plan.parse(changed),/INPUT_REFUSED/);
    }
    assert.throws(()=>require('../lib/tenant-resolution')({aliases:[{host:'127.0.0.1',tenant:plan.A}]}),error=>error.code==='TENANT_HOST_INVALID','BOOTSTRAP_NUMERIC_HOST_REFUSED');
    fs.chmodSync(dir,0o755);assert.throws(()=>plan.parse(input),/INPUT_REFUSED/);
  });
  it('feeds actual API RT and evaluator parsers with one metadata-linked config and no worker credentials in API',function(){
    const selected=plan.parse(input),layout=plan.layout('0123456789abcdef'),paths=Object.fromEntries(['api','realtime','evaluator','tenant-admin'].map(n=>[n,path.join(dir,n+'.json')]));
    const publicKeys=[plan.A,plan.B].map(tenant=>({tenant,kid:'key1',publicKey:Buffer.from(crypto.generateKeyPairSync('ed25519').publicKey.export({format:'jwk'}).x,'base64url').toString('base64')}));
    const docs=plan.documents({selected,layout,publicKeys,paths});for(const name of ['api','realtime','evaluator','tenant-admin'])fs.writeFileSync(paths[name],JSON.stringify(docs[name]));
    const url=name=>'postgres://synthetic-'+name+':synthetic@127.0.0.1:15432/bootstrap_test';
    const common={NS_API_INTERNAL_SOCKET:path.join(dir,'api.sock'),NS_REALTIME_INTERNAL_SOCKET:path.join(dir,'alarm.sock'),NS_EVALUATOR_INTERNAL_SOCKET:path.join(dir,'evaluator.sock'),NS_TENANT_ADMIN_INTERNAL_SOCKET:path.join(dir,'owner.sock'),RT_BOOTSTRAP_DISPLAY_PG:'postgres://synthetic-display:synthetic@127.0.0.1:15432/bootstrap_test',RT_BOOTSTRAP_ACTIVITY_PG:'postgres://synthetic-activity:synthetic@127.0.0.1:15432/bootstrap_test'};
    const api={...common,NS_SERVE_INTERNAL_SOCKET:common.NS_API_INTERNAL_SOCKET,RT_BOOTSTRAP_API_PG:url('api'),
      RT_BOOTSTRAP_READINESS_PG:url('readiness'),RT_BOOTSTRAP_ALARM_PG:url('alarm'),RT_BOOTSTRAP_VAULT_ROLE:'synthetic-role',...require('./fixtures/signing-secret').env()};
    const worker={...common,NS_SERVE_INTERNAL_SOCKET:common.NS_EVALUATOR_INTERNAL_SOCKET,RT_BOOTSTRAP_EVAL_PG:url('evaluator'),RT_BOOTSTRAP_OUTBOX_PG:url('outbox'),RT_BOOTSTRAP_SUPPRESSION_PG:url('suppression')};
    const realtime={...common,NS_SERVE_INTERNAL_SOCKET:common.NS_REALTIME_INTERNAL_SOCKET,RT_BOOTSTRAP_RT_PG:url('realtime')};
    // The lab's documents through each role's own validator (parse); roles read their
    // configuration from the environment (lib/server/serve/deployment-settings.js).
    const previewConfig=require('../lib/server/serve/preview-config'),evaluatorConfig=require('../lib/server/serve/evaluator-config');
    const accepted=previewConfig.parse(docs.api,api);
    assert.equal(docs.api.activity,true,'API_ACTIVITY_USES_SHARED_SERVING_CONNECTION');
    assert.equal(accepted.activity,true);
    assert.throws(()=>previewConfig.parse({...docs.api,activity:{connectionEnv:'RT_BOOTSTRAP_ACTIVITY_PG'}},api),/invalid API activity selection/,'OBSOLETE_API_ACTIVITY_CONNECTION_REFUSED');
    const evaluated=evaluatorConfig.parse(docs.evaluator,worker);
    const delivered=require('../lib/server/realtime/config').parse(docs.realtime,realtime);
    assert.deepEqual(delivered.tenantIds,evaluated.tenantIds,'BOOTSTRAP_SHARED_REGISTRY');
    assert.equal(delivered.completedOutput.consumer,evaluated.consumer,'BOOTSTRAP_ACTUAL_COMPLETED_SOURCE');
    assert.equal(evaluated.tenants.size,0,'registry parser does not fabricate tenant work');
    assert.deepEqual(Object.keys(evaluated.pgstream).filter(key=>!['outputPeer','outputPeers'].includes(key)),['bounds'],'EVALUATOR_HAS_NO_STREAM_SOURCE');
    for(const key of ['changeFeed','recoveryIntervalMs','settingsRefreshMs','tenants'])assert.equal(Object.hasOwn(docs.evaluator,key),false);
    assert.equal(Object.keys(api).some(key=>/EVAL_PG|OUTBOX_PG|SUPPRESSION_PG|STREAM_RECOVERY_PG/.test(key)),false,'BOOTSTRAP_API_NO_WORKER_CREDENTIALS');
    assert.equal(Object.keys(realtime).some(key=>/VAULT|SIGN|DECRYPT|SECRET/.test(key)),false);
    const ownerSource={...common,NS_SERVE_INTERNAL_SOCKET:common.NS_TENANT_ADMIN_INTERNAL_SOCKET,NS_OWNER_CREDENTIALS_PG:url('owner-credentials'),NS_OWNER_WRITER_PG:url('owner-writer'),NS_OWNER_READER_PG:url('owner-reader')};
    require('../lib/server/serve/owner-preview-config').parse(docs['tenant-admin'],ownerSource);

  });
  it('keeps the initial explicit cold evaluator bound below realtime while both actual role configuration parsers accept it and infrastructure stays pinned',async function(){
    const options={...bounds(),pageSize:1,evaluatorMaxRows:3,realtimeMaxRows:100};
    const selected=plan.parse({...input,env:{...input.env,NS_RT_BOOTSTRAP_OPTIONS_JSON:JSON.stringify(options)}});
    assert.equal(plan.parse(input).options.evaluatorMaxRows,options.maxRows);
    assert.equal(plan.parse(input).options.realtimeMaxRows,options.maxRows);
    const layout=plan.layout('0123456789abcdef'),paths=Object.fromEntries(['api','realtime','evaluator','tenant-admin'].map(n=>[n,path.join(dir,n+'.json')]));
    const docs=plan.documents({selected,layout,publicKeys:[],paths});fs.writeFileSync(paths.evaluator,JSON.stringify(docs.evaluator));
    const url=name=>'postgres://synthetic-'+name+':synthetic@127.0.0.1:15432/bootstrap_test';
    const env={RT_BOOTSTRAP_EVAL_PG:url('evaluator'),RT_BOOTSTRAP_OUTBOX_PG:url('outbox'),RT_BOOTSTRAP_SUPPRESSION_PG:url('suppression'),
      RT_BOOTSTRAP_RT_PG:url('realtime'),NS_API_INTERNAL_SOCKET:path.join(dir,'api.sock'),NS_REALTIME_INTERNAL_SOCKET:path.join(dir,'alarm.sock'),NS_EVALUATOR_INTERNAL_SOCKET:path.join(dir,'evaluator.sock'),NS_TENANT_ADMIN_INTERNAL_SOCKET:path.join(dir,'owner.sock'),RT_BOOTSTRAP_DISPLAY_PG:'postgres://synthetic-display:synthetic@127.0.0.1:15432/bootstrap_test',RT_BOOTSTRAP_ACTIVITY_PG:'postgres://synthetic-activity:synthetic@127.0.0.1:15432/bootstrap_test'};
    const evaluated=require('../lib/server/serve/evaluator-config').parse(docs.evaluator,{...env,NS_SERVE_INTERNAL_SOCKET:env.NS_EVALUATOR_INTERNAL_SOCKET});
    const delivered=require('../lib/server/realtime/config').parse(docs.realtime,{...env,NS_SERVE_INTERNAL_SOCKET:env.NS_REALTIME_INTERNAL_SOCKET});
    assert.equal(evaluated.maxRows,3,'BOOTSTRAP_COLD_EVALUATOR_BOUND');assert.equal(delivered.maxRows,100,'BOOTSTRAP_REALTIME_REMAINS_ADMITTED');
    for(const changes of [{evaluatorMaxRows:0},{evaluatorMaxRows:3,pageSize:4},{realtimeMaxRows:3,pageSize:4}]) {
      assert.throws(()=>plan.parse({...input,env:{...input.env,NS_RT_BOOTSTRAP_OPTIONS_JSON:JSON.stringify({...options,...changes})}}),/INPUT_REFUSED/);
    }
    assert.ok(plan.phases.includes('joined-consumer-plugin-ack'));
  });

  it('uses exact immutable image IDs and six exact consumed phase/carrier bindings',function(){
    assert.deepEqual(plan.phases,['joined-role-recovery','joined-data-parity','joined-consumer-handoff','joined-consumer-plugin-ack','joined-socket-epoch','joined-browser-consumer']);
    assert.equal(plan.phaseConfiguration('joined-consumer-plugin-ack').credentialEnv,'RT_BOOTSTRAP_ALARM_A_JSON');
    assert.equal(plan.phaseConfiguration('joined-consumer-handoff').credentialEnv,'RT_BOOTSTRAP_ALARM_A_JSON');
    assert.equal(plan.phaseConfiguration('joined-socket-epoch').epochStatusCredentialEnv,'RT_BOOTSTRAP_EPOCH_STATUS_JSON');
    assert.throws(()=>plan.phaseConfiguration('nearest-epoch'),/INPUT_REFUSED/);
    assert.equal(plan.parse(input).options.maxRows,100);
    for(const kind of ['postgres','mongo','vault'])for(const image of [kind+'@'+require('./fixtures/realtime-preview/early').plan.pins[kind],
      'prefix'+require('./fixtures/realtime-preview/early').plan.pins[kind],require('./fixtures/realtime-preview/early').plan.pins[kind].slice(0,-1)+'x']) {
      const resources=structuredClone(input.resources);resources.find(row=>row.kind===kind).image=image;
      assert.throws(()=>plan.parse({...input,resources}),/INPUT_REFUSED/,'BOOTSTRAP_IMAGE_EXACT_NOT_LOOKALIKE');
    }
  });
  it('seeds status as a separate least-privilege subject and encodes real token carriers for both namespaces',function(){
    const actor=plan.subjects.find(row=>row.id===plan.STATUS);assert(actor);assert.equal(actor.role,'status');
    assert.deepEqual(plan.rolePermissions.status,['api:status:read']);assert.notEqual(plan.STATUS,plan.SUBJECT);assert.notEqual(plan.STATUS,plan.STALE);
    const current=plan.credentials(0,plan.SUBJECT,'synthetic-wire-token'),status=plan.credentials(0,plan.STATUS,'synthetic-status-token');
    const {credentialFor}=require('../lib/server/realtime/authority');
    assert.deepEqual(credentialFor('/',JSON.parse(current.RT_BOOTSTRAP_EPOCH_READ_JSON)),{token:'synthetic-wire-token'});
    assert.deepEqual(credentialFor('/alarm',JSON.parse(current.RT_BOOTSTRAP_EPOCH_READ_JSON)),{accessToken:'synthetic-wire-token'});
    assert.deepEqual(credentialFor('/',JSON.parse(status.RT_BOOTSTRAP_EPOCH_STATUS_JSON)),{token:'synthetic-status-token'});
    assert.deepEqual(credentialFor('/alarm',JSON.parse(status.RT_BOOTSTRAP_EPOCH_STATUS_JSON)),{accessToken:'synthetic-status-token'});
    assert.deepEqual(credentialFor('/alarm',JSON.parse(current[plan.phaseConfiguration('joined-consumer-plugin-ack').credentialEnv])),{accessToken:'synthetic-wire-token'});
  });
  // The socket ns-access+jwt status-credential check is retired with that verifier
  // (decision deployment-signing-secret).
});
