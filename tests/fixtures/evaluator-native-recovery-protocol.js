'use strict';
// Recording ports for tests of preview composition, never native SQL. The
// writer-driven source (lib/writer-driven) has no stream recovery, slot or
// receipt.
function document(pgstream={}){
 return {bounds:pgstream.bounds};
}
function config(pgstream={}){
 const {bounds,outputPeer,outputPeers}=pgstream;
 return {bounds,...(outputPeer?{outputPeer}:{}),...(outputPeers?{outputPeers}:{})};
}
function writer(){
 return {sweepMs:60000};
}
function replay(){
 return {};
}
// Schema currency is role-readiness's one ledger inspect; composition tests replace that module themselves.
function mocks(){
 return {};
}
module.exports={document,config,writer,replay,mocks};
