'use strict';
const BOUNDS=['stepMs','recoveryMs','pendingMs'];
function validateBounds(value){
 if(!value||Object.keys(value).sort().join(',')!==[...BOUNDS].sort().join(',')||!BOUNDS.every(key=>Number.isSafeInteger(value[key])&&value[key]>0&&value[key]<=2147483647))throw new TypeError('Explicit delivery step, startup recovery and pending bounds required');
 return Object.freeze({...value});
}
function output(value){
 if(!value||Object.keys(value).join(',')!=='consumer'||!/^evaluator-[A-Za-z0-9_-]{1,100}$/.test(value.consumer))throw new TypeError('Explicit evaluator completed-output source required');
 return Object.freeze({...value});
}
// The evaluator's clinical bounds. Writer-driven input has no stream source,
// receiver, slot or login (decision writer-driven-transport-direction).
function parse(value){
 if(!value||Object.keys(value).join(',')!=='bounds')throw new TypeError('Explicit evaluator clinical bounds required');
 return Object.freeze({bounds:validateBounds(value.bounds)});
}
module.exports={parse,output,validateBounds};
