'use strict';
// covers: lib/server/serve/preview-domains.js
// Actual domain factories and handlers; SQL and HTTP stream ports are synthetic.
// The api builds one storage port per collection and source for the process
// (STATELESS-API-PORTS): the count does not grow with tenants or requests, and
// the one environment the ports share cannot be written.
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),{createRequire}=require('node:module');
const http=require('node:http'),{PassThrough}=require('node:stream'),express=require('express'),shiro=require('shiro-trie');
const scope=require('../lib/storage/tenant-scope');
const authentication=require('../lib/api3/tenant-authentication'),postgres=require('../lib/server/serve/postgres-domains');
const catalogue=require('../lib/server/tenant-app/domain-catalogue');
const domains=['entries','treatments','devicestatus','profile','food','activity'];
const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222';
function load(calls,transform=text=>text){
 const file=require.resolve('../lib/server/serve/preview-domains'),out={exports:{}},local=createRequire(file);
 const requireFor=name=>name==='./postgres-domains'?{...postgres,get:logical=>{const selected=postgres.get(logical);return {...selected,factory:options=>{calls.push(logical+':'+options.source);return selected.factory(options);}};}}:local(name);
 const source=fs.readFileSync(file,'utf8'),changed=transform(source);
 if(transform.required)assert.notEqual(changed,source,'the mutation applies');
 vm.runInThisContext('(function(require,module,exports){'+changed+'\n})',{filename:file})(requireFor,out,out.exports);return out.exports;
}
function request(app,tenant,url){
 const req=new http.IncomingMessage(new PassThrough()),res=new http.ServerResponse(req);req.method='GET';req.url=url;req.headers={accept:'application/json','x-tenant':tenant};
 return new Promise((resolve,reject)=>{res.end=function(value){this.finished=true;this.emit('finish');resolve({status:this.statusCode,body:value&&JSON.parse(String(value))});};app(req,res,error=>error?reject(error):resolve({status:404}));});
}
async function graphFor(transform,extra={}){
 const calls=[],factory=load(calls,transform);
 const config={domains,bindings:new Map([[A,{}],[B,{}]]),namespaces:{...Object.fromEntries(domains.map(n=>[n,'synthetic_'+n])),storageKeys:'synthetic_storage_keys'},legacyEnabled:true,contextEnabled:true,...extra};
 const connection={withTenant:(tenant,fn)=>scope.withTenant(tenant,fn),transaction:fn=>fn(),withSavepoint:fn=>fn(),async query(sql){await Promise.resolve();if(sql.includes("current_setting('server_version')"))return{rows:[{version:'protocol'}]};if(sql.startsWith('SELECT'))return{rows:[]};throw Error('UNEXPECTED_PROTOCOL_SQL');}};
 return {calls,graph:await factory({config,connection,exchange:async()=>null})};
}
async function criterion(transform){
 const {calls,graph}=await graphFor(transform);
 const expected=domains.flatMap(logical=>[...(catalogue.get(logical).v3?[logical+':v3']:[]),...(catalogue.get(logical).legacy?[logical+':v1/internal']:[])]);
 assert.deepEqual([...calls].sort(),[...expected].sort(),'ONE_PORT_PER_COLLECTION_AND_SOURCE_AT_STARTUP');
 await graph.prepareTenant(A);await graph.prepareTenant(B);
 const app=express();app.use((req,res,next)=>{req.tenantContext={tenant:req.headers['x-tenant']};const rights=shiro.new();rights.add('*');authentication.bind(req,{shiros:[rights]});req.tenantAuthenticate=async()=>authentication.bind(req,{shiros:[rights]});next();});
 app.use('/api/v3',graph.data);app.use(['/api/v1','/api/v2'],graph.legacyRouter);
 for(const tenant of [A,B,A,B])assert.equal((await request(app,tenant,'/api/v3/entries')).status,200);
 for(const tenant of [A,B,A,B])assert.equal((await scope.withTenant(tenant,()=>request(app,tenant,'/api/v1/food'))).status,200);
 assert.equal(calls.length,expected.length,'PORTS_MUST_NOT_GROW_WITH_TENANTS_OR_REQUESTS');
}
const operation=tenant=>({tenant,actor:{tenant,permissions:{}},args:[{collection:'entries'}]});
async function sharedEnvironment(transform){
 const {graph}=await graphFor(transform,{socketForwarding:true});
 const a=await scope.withTenant(A,()=>graph.socketContextFor(operation(A))),b=await scope.withTenant(B,()=>graph.socketContextFor(operation(B)));
 assert.equal(a.env,b.env,'the fixture reaches the one process environment');
 return {a:a.env,b:b.env};
}
describe('per-process domain ports',function(){
 let prior;beforeEach(()=>{prior=scope.getTenancyMode();scope.setTenancyMode('multi');});afterEach(()=>scope.setTenancyMode(prior));
 it('builds each source/domain port once at startup, for any number of tenants and requests',()=>criterion());
 it('control: a second port for one collection and source is caught',async()=>{
  const transform=text=>text.replace("ports.set(logical + ':v3', factory(options('v3')));","ports.set(logical + ':v3', factory(options('v3'))); factory(options('v3'));");transform.required=true;
  await assert.rejects(criterion(transform),/ONE_PORT_PER_COLLECTION_AND_SOURCE_AT_STARTUP/);await criterion();
 });
 it('refuses a write to the shared environment instead of carrying it to another tenant',async()=>{
  const {a,b}=await sharedEnvironment();
  for(const write of [env=>{env.settings.units='mmol';},env=>{env.settings.enable.push('synthetic');},env=>{env.settings.thresholds.bgHigh=1;},
   env=>{env.extendedSettings.devicestatus={days:2};},env=>{env.entries_collection='other';},env=>{env.synthetic=true;},env=>{delete env.settings;}]){
   assert.throws(()=>write(a),TypeError);
  }
  assert.equal(b.settings.units,'mg/dl');assert.equal(b.settings.enable.includes('synthetic'),false);assert.equal(b.entries_collection,'entries');assert.equal('synthetic' in b,false);
 });
 it('control: without the freeze one tenant\'s write is read by the other',async()=>{
  const transform=text=>text.replace('  freeze(env);\n','');transform.required=true;
  const {a,b}=await sharedEnvironment(transform);
  a.settings.units='mmol';
  assert.equal(b.settings.units,'mmol','UNFROZEN_SHARED_ENVIRONMENT_LEAKS');
 });
});
