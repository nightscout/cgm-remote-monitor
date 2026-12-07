'use strict';
// Executes the ACTUAL fixture .open/.close code of evaluator-consumers-native.js on the real baseline database
// (tests/support/postgres-baseline.js). Only the process facade (env, kill), child_process.fork, /proc/<pid>/stat
// and the internal transport are replaced, so a test can observe how the fixture starts, groups and kills its
// consumer process. The fixture creates no schema and no role: those protocols left with the catalogues.
const fs=require('node:fs'),path=require('node:path'),Module=require('node:module'),vm=require('node:vm');
module.exports=function openProtocol({env,...options}={}) {
  if(!env||typeof env!=='object'||Array.isArray(env)||typeof env.NS_TEST_POSTGRES_ADMIN_URI!=='string') {
    throw new TypeError('Explicit synthetic fixture environment required');
  }
  const calls=[],cache=new Map();
  const processFacade=Object.freeze({env:Object.freeze({...env}),execPath:process.execPath,kill(pid,signal){calls.push({kind:'kill-owned-process',pid,signal});}});
  const fixtures=__dirname,app=path.resolve(fixtures,'../..');
  function load(file) {
    if(cache.has(file))return cache.get(file).exports;
    const m=new Module(file,module);m.filename=file;m.paths=Module._nodeModulePaths(path.dirname(file));cache.set(file,m);
    const actual=Module.createRequire(file);
    m.require=id=>{
      if(id==='node:child_process'&&options.fork)return {...actual(id),fork:options.fork};
      if(id==='node:fs'&&options.procStat)return {...fs,readFileSync(file,...args){if(file==='/proc/424242/stat')return options.procStat;return fs.readFileSync(file,...args);}};
      if(id==='process'||id==='node:process')return processFacade;
      const resolved=actual.resolve(id);
      if(resolved===path.join(app,'lib/server/internal-api/transport.js')&&options.ipc)return options.ipc;
      if(resolved.startsWith(fixtures+path.sep)&&resolved.endsWith('.js'))return load(resolved);
      return actual(id);
    };
    // Keep the original source as the function body so its 'use strict'
    // directive and CommonJS exports/require/module semantics remain intact.
    // A lexical process parameter consumes only this protocol's owned env.
    const source=fs.readFileSync(file,'utf8');
    const body=file===path.join(fixtures,'evaluator-consumers-native.js')&&options.changeConsumer?options.changeConsumer(source):source;
    const compiled=vm.compileFunction(body,['exports','require','module','__filename','__dirname','process'],{filename:file});
    const localRequire=Object.assign(id=>m.require(id),actual);
    compiled.call(m.exports,m.exports,localRequire,m,file,path.dirname(file),processFacade);
    return m.exports;
  }
  return {factory:load(path.join(fixtures,'evaluator-consumers-native.js')),calls};
};
