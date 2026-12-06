'use strict';
// Actual HTTP handlers with in-memory IncomingMessage/ServerResponse; no listener.
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {createRequire}=require('node:module'),{EventEmitter}=require('node:events');
const http=require('node:http'),{PassThrough}=require('node:stream');
const express=require('express'),shiro=require('shiro-trie');
const environment=require('../lib/server/tenant-app/environment'),scope=require('../lib/storage/tenant-scope');
const authentication=require('../lib/api3/tenant-authentication');
const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222';
function load(relative,replace,mutate=s=>s){const file=require.resolve(relative),local=createRequire(file),out={exports:{}};vm.runInThisContext('(function(require,module,exports){'+mutate(fs.readFileSync(file,'utf8'))+'\n})',{filename:file})(name=>replace(name,local),out,out.exports);return out.exports;}
function dispatch(app,url){return new Promise((resolve,reject)=>{const socket=new PassThrough(),req=new http.IncomingMessage(socket);req.method='GET';req.url=url;req.headers={accept:'application/json'};const res=new http.ServerResponse(req);res.end=function(body){this.finished=true;this.emit('finish');resolve({status:this.statusCode,body:body?JSON.parse(String(body)):null});};app(req,res,error=>error?reject(error):resolve({status:404}));});}
const quiet=async fn=>{const a=console.info,b=console.log;console.info=console.log=()=>{};try{return await fn();}finally{console.info=a;console.log=b;}};
describe('tenant API constructs only selected HTTP route trees',function(){
 // The api builds its v3 Collections once for the process (STATELESS-API-PORTS). The demand-created
 // per-tenant Collections these tests used to assert, and their control, went with the per-tenant service.
 it('builds its v3 Collections once for the process, with no clinical read; tenants and unmatched dispatch allocate nothing',async function(){
  const previous=scope.getTenancyMode();scope.setTenancyMode('multi');
  try { await quiet(async()=>{
   const f=await require('./fixtures/preview-domain-allocation').fixture();
   const built={apps:0,collections:5,mapped:0};
   assert.deepEqual(f.counts,built,'ONE_COLLECTION_PER_V3_DOMAIN_AT_STARTUP');
   await Promise.all(f.tenants.map(t=>f.graph.prepareTenant(t)));
   assert.deepEqual(f.counts,built,'A_TENANT_MUST_NOT_CONSTRUCT_COLLECTIONS');
   for(const tenant of f.tenants) assert.equal(f.queries.filter(q=>q.tenant===tenant).length,0,'TENANT_PREPARATION_MUST_NOT_READ_CLINICAL_DATA');
   await f.select(f.tenants[0]);await f.select(f.tenants[0]);
   assert.deepEqual(f.counts,built);
   await f.select(f.tenants[1]);await f.select(f.tenants[0],'food');
   assert.deepEqual(f.counts,built);
  }); } finally {scope.setTenancyMode(previous);}
 });
 it('does not touch unavailable clinical storage at construction or while preparing a tenant, and refuses unknown tenants',async function(){
  const previous=scope.getTenancyMode();scope.setTenancyMode('multi');
  try {await quiet(async()=>{
   const fault=new Error('synthetic clinical storage unavailable');
   const f=await require('./fixtures/preview-domain-allocation').fixture({onQuery:sql=>{
    if(sql.includes('current_setting')) return;
    throw fault;
   }});
   for(const tenant of f.tenants) await f.graph.prepareTenant(tenant);
   await assert.rejects(f.graph.prepareTenant('unknown'),/Unknown preview tenant/);
   assert.deepEqual(f.counts,{apps:0,collections:5,mapped:0});
  });}finally{scope.setTenancyMode(previous);}
 });

 it('keeps snapshot wrappers without constructing either legacy HTTP version',async function(){await quiet(async()=>{let v1=0,v2=0;const create=load('../lib/server/tenant-app/legacy-domains',(name,local)=>name==='../../api'?(...args)=>{v1++;return local(name)(...args);}:name==='../../api2'?(...args)=>{v2++;return local(name)(...args);}:local(name));const graph=create({env:environment(),ctx:{storagePorts:{resolve:()=>null},bus:new EventEmitter(),ddata:{},cache:{}},domains:['entries']});assert(graph.context.entries);assert.equal(v1,0);assert.equal(v2,0);const first=graph.v1;assert.equal(graph.v1,first);assert.equal(v1,1);assert.equal(v2,0);const second=graph.v2;assert.equal(graph.v2,second);assert.equal(v1,1);assert.equal(v2,1);});});
 it('serves every tenant from the one v3 collection per domain and preserves actual replies; control: a Collection per request is caught',async function(){const previous=scope.getTenancyMode();scope.setTenancyMode('multi');try{await quiet(async()=>{
  const names=['entries','treatments','devicestatus','profile','food','activity'],v3=['entries','treatments','devicestatus','profile','food'];
  async function criterion(mutate){
   const mapped=[];const create=load('../lib/server/serve/preview-domains',(name,local)=>name==='../../api3/generic/collection'?function(options){mapped.push(options.colName);return new (local(name))(options);}:local(name),mutate);
   const graph=await create({config:{domains:names,legacyEnabled:false,contextEnabled:true,bindings:new Map([[A,{}],[B,{}]]),namespaces:{...Object.fromEntries(names.map(n=>[n,'synthetic_'+n])),storageKeys:'synthetic_keys'}},connection:{withTenant:(t,fn)=>scope.withTenant(t,fn),transaction:fn=>fn(),withSavepoint:fn=>fn(),async query(sql){return {rows:sql.includes("current_setting('server_version')")?[{version:'protocol'}]:[]};}},exchange:async()=>null});
   await graph.prepareTenant(A);await graph.prepareTenant(B);assert.deepEqual(mapped,v3,'ONE_COLLECTION_PER_V3_DOMAIN_AT_STARTUP');
   const app=express();let tenant=A;app.use((req,res,next)=>{req.tenantContext={tenant};const permissions=shiro.new();permissions.add('api:*:read');authentication.bind(req,{shiros:[permissions]});next();});app.use('/api/v3',graph.data);
   for(let i=0;i<2;i++){const result=await dispatch(app,i===0?'/api/v3/EnTrIeS':'/api/v3/entries');assert.equal(result.status,200);assert.deepEqual(result.body.result,[]);}
   tenant=B;assert.equal((await dispatch(app,'/api/v3/entries')).status,200);assert.equal((await dispatch(app,'/api/v3/food')).status,200);
   assert.deepEqual(mapped,v3,'COLLECTIONS_MUST_NOT_GROW_WITH_TENANTS_OR_REQUESTS');
  }
  await criterion();
  const needle='col: collections[logical] })';
  await assert.rejects(criterion(s=>{assert(s.includes(needle));return s.replace(needle,"col: new Collection({ ctx: v3Context, env, app: v3Settings, colName: logical, storageColName: logical, ...catalogue.get(logical), ...storagePorts.resolve({ logical, source: 'v3' }) }) })");}),/COLLECTIONS_MUST_NOT_GROW_WITH_TENANTS_OR_REQUESTS/);
 });}finally{scope.setTenancyMode(previous);}});
});
