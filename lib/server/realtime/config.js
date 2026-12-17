'use strict';
const c=require('./contract');
const listenerConfig=require('../internal-api/listener-config');
const MAX_SOCKETS_REMOVED='REALTIME_CONFIG_MAX_SOCKETS_REMOVED';
const invalid=()=>c.fail('REALTIME_CONFIG_REFUSED');
function parse(value,source,internal=listenerConfig.resolve(['realtime'],source)){
  if(c.object(value)&&Object.hasOwn(value,'maxSockets'))throw Object.assign(new Error(MAX_SOCKETS_REMOVED+': remove maxSockets; connection limits belong to the edge'),{code:MAX_SOCKETS_REMOVED});
  if(!c.object(value)||!value.registry||['tenants','admissionFileEnv'].some(key=>Object.hasOwn(value,key)))c.fail('REALTIME_REGISTRY_REQUIRED');
  if(!value.completedOutput||['pageSize','recoveryIntervalMs','settingsRefreshMs','socketOrderDomains','changeFeed'].some(key=>Object.hasOwn(value,key)))c.fail('REALTIME_COMPLETED_OUTPUT_REQUIRED');
  const fields=['version','postgres','consumer','maxRows','maxBytes','registry','maxMessageBytes','operationTimeoutMs','completedOutput','tenantSettings','resolution'];
  const timings=['authorizationRecheckMs','unauthorizedDeadlineMs'];
  if(!c.exact(value,fields,[...timings,'maxTenants'])||value.version!==1||(value.maxTenants!==undefined&&!c.integer(value.maxTenants))||['maxRows','maxBytes','maxMessageBytes','operationTimeoutMs'].some(key=>!c.integer(value[key]))||
    timings.some(key=>value[key]!==undefined&&!c.integer(value[key],2147483647))||value.operationTimeoutMs>2147483647||!/^realtime-[A-Za-z0-9_-]{1,112}$/.test(value.consumer)||
    !c.exact(value.postgres,['connectionEnv']))invalid();
  const connectionString=c.reference(value.postgres.connectionEnv,source);
  require('../serve/evaluator-consumer-config').endpoint(connectionString);
  const completedOutput=require('../../pgstream/config').output(value.completedOutput);
  const tenantSettings=require('../serve/settings-config')(value.tenantSettings,source,{connections:[connectionString]},{invalid});
  const registry=require('../serve/registry-config').registry(value.registry,invalid);
  // The one peer list (decision deployment-ingress-peer-list-trust): socket host resolution trusts forwarded headers only from it.
  if(!c.exact(value.resolution,['trustProxy']))invalid();
  let trustedProxy;try{trustedProxy=require('../serve/peer-trust').predicate(value.resolution.trustProxy);}catch{invalid();}
  const api=internal.peer('api',{maxBytes:value.maxMessageBytes,timeoutMs:value.operationTimeoutMs});
  return {...value,maxTenants:value.maxTenants??registry.maxTenants,connectionString,completedOutput,tenantSettings,registry,trustedProxy,tenantIds:Object.freeze([require('../serve/registry-config').TENANT_SET]),tenants:new Map(),api,
    infrastructure:c.identity([value,connectionString,tenantSettings,api])};
}
// The realtime configuration, built from the environment (lib/server/serve/deployment-settings.js).
function load(raw,internal){
  const settings=require('../serve/deployment-settings'),source=settings.withSecrets(raw);
  let initial;
  try{initial=parse(settings.configuration('realtime',source),source,internal);}
  catch(error){if([MAX_SOCKETS_REMOVED,'REALTIME_REGISTRY_REQUIRED','REALTIME_COMPLETED_OUTPUT_REQUIRED','TRUST_PROXY_REQUIRED'].includes(error?.code))throw error;invalid();}
  const ownership=require('../../realtime-ownership').load(source);
  // Registry membership and committed presentation settings are the only live
  // tenant authority. The configuration has no per-tenant state to poll.
  return Object.freeze({...initial,ownership,admission:null,readCurrent:null,readAll:null});
}
module.exports={parse,load,MAX_SOCKETS_REMOVED};
