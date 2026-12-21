'use strict';

var wares = {
  sendJSONStatus : require('./send-json-status'),
  bodyParser : {
    json: require('express').json,
    urlencoded: require('express').urlencoded,
    raw: require('express').raw,
    text: require('express').text
  },
  compression : require('compression'),
  obscureDeviceProvenance: require('./obscure-provenance')
};

function extensions (list) {
  return require('./express-extension-to-accept')(list);
}

function configure (env) {
  return {
    sendJSONStatus: wares.sendJSONStatus( ),
    bodyParser: wares.bodyParser,
    uploadJsonParser: wares.bodyParser.json({ limit: require('./body-limits')(env).upload }),
    jsonParser: wares.bodyParser.json({
      limit: '1Mb',
    }),
    urlencodedParser: wares.bodyParser.urlencoded({
      limit: '1Mb',
      extended: true,
      parameterLimit: 50000
    }),
    rawParser: wares.bodyParser.raw({
      limit: '1Mb'
    }),
    compression: wares.compression,
    extensions: extensions,
    obscure_device: wares.obscureDeviceProvenance(env)
  };
}

configure.wares = wares;
module.exports = configure;
