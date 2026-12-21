'use strict';
// covers: lib/storage/postgres-connection.js
// A tenant-scope window installed on the connection module: an application connection refuses a superuser
// login and a database other than the window's datastore, at connection start. Disposable PostgreSQL only.
const assert=require('node:assert/strict');
const {Pool}=require('pg');
const connect=require('../lib/storage/postgres-connection');
const {optInSuite}=require('./support/opt-in');
const baseline=require('./support/postgres-baseline');

optInSuite(!!process.env.NS_TEST_POSTGRES_ADMIN_URI,'NS_TEST_POSTGRES_ADMIN_URI')('native generation datastore and pre-start role admission',function(){
 this.timeout(60000);
 let lab,lowerURI,pool,window,releaseWindow;
 const stores=[];
 async function open(name='snapshot-native-normal',connectionString=lowerURI){const store=await connect({connectionString,application_name:name,max:1});stores.push(store);return store;}
 before(async function(){
  lab=await baseline.open();
  lowerURI=await lab.login('api');
  pool=new Pool({connectionString:await lab.login('operator'),max:2});
  window=require('../lib/tenant-lifecycle/operation-window').create({lockRule:'tenant-id-sha256-v1',pool});await window.ready();releaseWindow=connect.installOperationWindow(window);await open();
 });
 after(async function(){
  try{
   try{for(const store of stores.reverse())await store.end();}finally{releaseWindow?.();await window?.close();await pool?.end();}
  }finally{await lab?.close();}
 });
 it('refuses a native elevated role and a foreign database during role connection startup',async function(){
  await assert.rejects(open('snapshot-native-superuser',lab.url), /NOSUPERUSER NOBYPASSRLS/);
  const url=new URL(lowerURI);url.pathname='/postgres';
  await assert.rejects(open('snapshot-native-wrong-database',url.toString()),{code:'POSTGRES_GENERATION_DATASTORE_MISMATCH'});
 });
});
