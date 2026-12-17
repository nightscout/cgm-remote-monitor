'use strict';
module.exports=function(extra={}){
 const value={version:1,postgres:{connectionEnv:'RT_DB'},consumer:'realtime-test',maxRows:100,maxBytes:100000,maxTenants:10,maxMessageBytes:10000,operationTimeoutMs:1000,
  registry:{refreshMs:500},completedOutput:{consumer:'evaluator-test'},
  tenantSettings:{connectionEnv:'RT_SETTINGS_DB'},resolution:{trustProxy:'false'},...extra};
 return {value,source:{RT_DB:'postgres://synthetic:synthetic@127.0.0.1/disposable_test',RT_SETTINGS_DB:'postgres://settings:synthetic@127.0.0.1/disposable_test',NS_API_INTERNAL_SOCKET:'/tmp/a.sock'}};
};
