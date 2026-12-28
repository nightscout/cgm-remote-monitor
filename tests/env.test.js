'use strict';

var should = require('should');
var fs = require('fs');
var os = require('os');
var path = require('path');

describe('env', function () {
  var tempDirs = [];

  function writeTempFile(data) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightscout-api-secret-'));
    const fullPath = path.join(tempDir, 'api_secret');
    tempDirs.push(tempDir);
    fs.writeFileSync(fullPath, data);
    return fullPath;
  }

  afterEach(function () {
    delete process.env.API_SECRET;
    delete process.env.API_SECRET_FILE;

    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it('uses the mounted site signing key across restarts and requires reauthentication on rotation', function () {
    const original = process.env.JWT_SIGNING_KEY_FILE;
    const configure = require('../lib/server/env');
    try {
      delete process.env.JWT_SIGNING_KEY_FILE;
      const previous = configure().enclave.signJWT({ accessToken: 'fixture' });
      const key = require('node:crypto').randomBytes(32).toString('hex');
      process.env.JWT_SIGNING_KEY_FILE = writeTempFile(key + '\n');
      const first = configure().enclave;
      first.verifyJWTWithReason(previous).reason.should.equal('invalid');
      const session = first.signJWT({ accessToken: 'fixture' });
      process.env.JWT_SIGNING_KEY_FILE = writeTempFile(key);
      configure().enclave.verifyJWT(session).accessToken.should.equal('fixture');
      process.env.JWT_SIGNING_KEY_FILE = writeTempFile(require('node:crypto').randomBytes(32).toString('hex'));
      configure().enclave.verifyJWTWithReason(session).reason.should.equal('invalid');
      delete process.env.JWT_SIGNING_KEY_FILE;
      configure().enclave.verifyJWT(previous).accessToken.should.equal('fixture');
    } finally {
      if (original === undefined) delete process.env.JWT_SIGNING_KEY_FILE;
      else process.env.JWT_SIGNING_KEY_FILE = original;
    }
  });

  it('fails startup without disclosing a configured missing, blank or short signing key', function () {
    const original = process.env.JWT_SIGNING_KEY_FILE;
    const configure = require('../lib/server/env');
    try {
      const short = writeTempFile('too short');
      for (const file of ['', short, short + '-missing', writeTempFile('  \n')]) {
        process.env.JWT_SIGNING_KEY_FILE = file;
        (() => configure()).should.throw('JWT_SIGNING_KEY_FILE must point to a readable signing key of at least 32 bytes');
      }
    } finally {
      if (original === undefined) delete process.env.JWT_SIGNING_KEY_FILE;
      else process.env.JWT_SIGNING_KEY_FILE = original;
    }
  });

  it('preserves unset, direct and explicit proxy configuration modes', function () {
    const original = process.env.TRUST_PROXY;
    const azure = process.env.CUSTOMCONNSTR_TRUST_PROXY;
    try {
      delete process.env.CUSTOMCONNSTR_TRUST_PROXY;
      for (const value of [undefined, '', 'false', '127.0.0.1,::1']) {
        if (value === undefined) delete process.env.TRUST_PROXY;
        else process.env.TRUST_PROXY = value;
        require('../lib/server/env')().trustProxy.should.equal(value || '');
      }
      delete process.env.TRUST_PROXY;
      process.env.CUSTOMCONNSTR_TRUST_PROXY = 'false';
      require('../lib/server/env')().trustProxy.should.equal('false');
    } finally {
      if (original === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = original;
      if (azure === undefined) delete process.env.CUSTOMCONNSTR_TRUST_PROXY;
      else process.env.CUSTOMCONNSTR_TRUST_PROXY = azure;
    }
  });

  it('keeps experimental API v3 warnings disabled by default and permits explicit opt-in', function () {
    const keys = ['API_V3_DATA_WARNINGS', 'CUSTOMCONNSTR_API_V3_DATA_WARNINGS'];
    const saved = keys.map(key => process.env[key]);
    try {
      keys.forEach(key => { delete process.env[key]; });
      require('../lib/server/env')().apiV3DataWarnings.should.equal(false);
      process.env.API_V3_DATA_WARNINGS = 'true';
      require('../lib/server/env')().apiV3DataWarnings.should.equal(true);
      process.env.API_V3_DATA_WARNINGS = 'false';
      require('../lib/server/env')().apiV3DataWarnings.should.equal(false);
    } finally {
      keys.forEach((key, i) => {
        if (saved[i] === undefined) delete process.env[key];
        else process.env[key] = saved[i];
      });
    }
  });

  it('should not set the API key without API_SECRET or API_SECRET_FILE', function () {
    delete process.env.API_SECRET;
    delete process.env.API_SECRET_FILE;

    var env = require( '../lib/server/env' )();

    env.enclave.isApiKeySet().should.equal(false);
  });

  it('should read and trim the API key from API_SECRET_FILE if it is valid', function () {
    const apiSecretFile = 'this is another pass phrase\n';
    const hashFile = 'c79c6db1070da3537d0162e60647b0a588769f8d';
    process.env.API_SECRET_FILE = writeTempFile(apiSecretFile);

    var env = require( '../lib/server/env' )();

    env.enclave.isApiKeySet().should.equal(true);
    env.enclave.isApiKey(hashFile).should.equal(true);
  });

  it('should raise an error when API_SECRET_FILE does not exist', function () {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightscout-api-secret-'));
    tempDirs.push(tempDir);
    const nonexistentPath = path.join(tempDir, 'missing_api_secret');
    process.env.API_SECRET_FILE = nonexistentPath;

    var env = require( '../lib/server/env' )();

    env.enclave.isApiKeySet().should.equal(false);
    env.err.length.should.equal(1);

    const error = env.err.pop();
    error.should.have.property('desc');
    error.desc.should.match(/API_SECRET_FILE/);
    error.desc.should.match(/no such file or directory/);
  });

  it('should use API_SECRET when API_SECRET_FILE is also specified', function () {
    const apiSecretEnv = 'this is my long pass phrase';
    const hashEnv = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';
    process.env.API_SECRET = apiSecretEnv;

    const apiSecretFile = 'this is another pass phrase';
    const hashFile = 'c79c6db1070da3537d0162e60647b0a588769f8d';
    process.env.API_SECRET_FILE = writeTempFile(apiSecretFile);

    var env = require( '../lib/server/env' )();

    env.enclave.isApiKeySet().should.equal(true);
    env.enclave.isApiKey(hashEnv).should.equal(true);
    env.enclave.isApiKey(hashFile).should.equal(false);
  });

  it( 'show the right plugins', function () {
    process.env.SHOW_PLUGINS = 'iob';
    process.env.ENABLE = 'iob cob';

    var env = require( '../lib/server/env' )();
    var showPlugins = env.settings.showPlugins;
    showPlugins.should.containEql( 'iob' );
    showPlugins.should.containEql( 'delta' );
    showPlugins.should.containEql( 'direction' );
    showPlugins.should.containEql( 'upbat' );

    delete process.env.SHOW_PLUGINS;
    delete process.env.ENABLE;
  } );

  it( 'get extended settings', function () {
    process.env.ENABLE = 'scaryplugin';
    process.env.SCARYPLUGIN_DO_THING = 'yes';

    var env = require( '../lib/server/env' )();
    env.settings.isEnabled( 'scaryplugin' ).should.equal( true );

    //Note the camelCase
    env.extendedSettings.scaryplugin.doThing.should.equal( 'yes' );

    delete process.env.ENABLE;
    delete process.env.SCARYPLUGIN_DO_THING;
  } );

  describe( 'extended settings type conversion', function () {
    var VARS = [ 'ENABLE', 'CONNECT_SOURCE', 'CONNECT_SHARE_ACCOUNT_NAME', 'CONNECT_SHARE_PASSWORD'
               , 'BRIDGE_INTERVAL', 'PROFILE_HISTORY', 'PUSHOVER_API_TOKEN', 'PUSHOVER_ALARM_KEY' ];

    function clear () {
      VARS.forEach( function eachVar ( name ) { delete process.env[name]; } );
    }

    beforeEach( function () {
      clear();
      process.env.ENABLE = 'bridge connect profile pushover';
    } );

    afterEach( clear );

    // Dexcom issues phone numbers as account names, and Number('+15551234567')
    // drops the plus. A password keeps its leading zeros for the same reason.
    it( 'keeps a phone-number Dexcom account name and a leading-zero password as typed', function () {
      process.env.CONNECT_SOURCE = 'dexcomshare';
      process.env.CONNECT_SHARE_ACCOUNT_NAME = '+15551234567';
      process.env.CONNECT_SHARE_PASSWORD = '007700';

      var env = require( '../lib/server/env' )();

      env.extendedSettings.connect.shareAccountName.should.equal( '+15551234567' );
      env.extendedSettings.connect.sharePassword.should.equal( '007700' );
    } );

    it( 'still converts a numeric setting on a plugin that has credentials', function () {
      process.env.BRIDGE_INTERVAL = '150000';

      var env = require( '../lib/server/env' )();

      env.extendedSettings.bridge.interval.should.equal( 150000 );
    } );

    // pushover.js disables a push category with `key === false`
    it( 'still converts on and off to booleans', function () {
      process.env.PROFILE_HISTORY = 'on';
      process.env.PUSHOVER_API_TOKEN = 'dummy_token_abc';
      process.env.PUSHOVER_ALARM_KEY = 'off';

      var env = require( '../lib/server/env' )();

      env.extendedSettings.profile.history.should.equal( true );
      env.extendedSettings.pushover.alarmKey.should.equal( false );
    } );
  } );

  it( 'add pushover to enable if one of the env vars is set', function () {
    process.env.PUSHOVER_API_TOKEN = 'abc12345';

    var env = require( '../lib/server/env' )();
    env.settings.enable.should.containEql( 'pushover' );
    env.extendedSettings.pushover.apiToken.should.equal( 'abc12345' );

    delete process.env.PUSHOVER_API_TOKEN;
  } );

  it( 'add pushover to enable if one of the weird azure env vars is set', function () {
    process.env.CUSTOMCONNSTR_PUSHOVER_API_TOKEN = 'abc12345';

    var env = require( '../lib/server/env' )();
    env.settings.enable.should.containEql( 'pushover' );
    env.extendedSettings.pushover.apiToken.should.equal( 'abc12345' );

    delete process.env.PUSHOVER_API_TOKEN;
  } );

  it( 'readENVTruthy ', function () {
    process.env.INSECURE_USE_HTTP = 'true';
    var env = require( '../lib/server/env' )();
    env.insecureUseHttp.should.be.true();
    process.env.INSECURE_USE_HTTP = 'false';
    env = require( '../lib/server/env' )();
    env.insecureUseHttp.should.be.false();
    process.env.INSECURE_USE_HTTP = 'not set ok, so use default value false';
    env = require( '../lib/server/env' )();
    env.insecureUseHttp.should.be.false();
    delete process.env.INSECURE_USE_HTTP; // unset INSECURE_USE_HTTP
    process.env.SECURE_HSTS_HEADER = 'true';
    env = require( '../lib/server/env' )();
    env.insecureUseHttp.should.be.false(); // not defined should be false
    env.secureHstsHeader.should.be.true();
  });

  it( 'names a mistyped on/off setting once, without its value, and uses the default (BF-306)', function () {
    var original = process.env.SECURE_CSP, warn = console.warn, warnings = [];
    console.warn = function (message) { warnings.push(String(message)); };
    function warningsFor (value) {
      warnings = [];
      if (value === undefined) delete process.env.SECURE_CSP;
      else process.env.SECURE_CSP = value;
      var env = require( '../lib/server/env' )();
      env.secureCsp.should.equal(typeof value === 'string' && /^(on|true)$/i.test(value.trim()));
      return warnings.filter(function (w) { return w.startsWith('SECURE_CSP '); });
    }
    try {
      ['yes', '1', 'pasted-by-mistake'].forEach(function (value) {
        warningsFor(value).should.eql(['SECURE_CSP is ignored: it must be on, off, true or false.']);
      });
      [undefined, '', ' ', 'on', 'off', 'true', 'false', 'True', 'OFF', ' on '].forEach(function (value) {
        warningsFor(value).should.eql([], String(value));
      });
    } finally {
      console.warn = warn;
      if (original === undefined) delete process.env.SECURE_CSP;
      else process.env.SECURE_CSP = original;
    }
  });

  it( 'tolerates the two real-client count shapes by default and supports opting out', function () {
    var names = ['API_V1_COUNT_LEADING_NUMBER', 'API_V1_COUNT_ZERO_WINDOW'];
    var original = names.map(function (name) { return process.env[name]; });

    try {
      names.forEach(function (name) { delete process.env[name]; });
      var env = require( '../lib/server/env' )();
      env.apiV1CountLeadingNumber.should.be.true();
      env.apiV1CountZeroWindow.should.be.true();

      process.env.API_V1_COUNT_LEADING_NUMBER = 'false';
      process.env.API_V1_COUNT_ZERO_WINDOW = 'false';
      env = require( '../lib/server/env' )();
      env.apiV1CountLeadingNumber.should.be.false();
      env.apiV1CountZeroWindow.should.be.false();
    } finally {
      names.forEach(function (name, i) {
        if (original[i] === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = original[i];
        }
      });
    }
  });

  it( 'allows unrestricted frame embedding by default and supports opting out', function () {
    var originalValue = process.env.ALLOW_UNRESTRICTED_FRAME_EMBEDDING;

    try {
      delete process.env.ALLOW_UNRESTRICTED_FRAME_EMBEDDING;
      var env = require( '../lib/server/env' )();
      env.allowUnrestrictedFrameEmbedding.should.be.true();

      process.env.ALLOW_UNRESTRICTED_FRAME_EMBEDDING = 'false';
      env = require( '../lib/server/env' )();
      env.allowUnrestrictedFrameEmbedding.should.be.false();

      process.env.ALLOW_UNRESTRICTED_FRAME_EMBEDDING = 'true';
      env = require( '../lib/server/env' )();
      env.allowUnrestrictedFrameEmbedding.should.be.true();

      process.env.ALLOW_UNRESTRICTED_FRAME_EMBEDDING = 'invalid';
      env = require( '../lib/server/env' )();
      env.allowUnrestrictedFrameEmbedding.should.be.true();
    } finally {
      if (originalValue === undefined) {
        delete process.env.ALLOW_UNRESTRICTED_FRAME_EMBEDDING;
      } else {
        process.env.ALLOW_UNRESTRICTED_FRAME_EMBEDDING = originalValue;
      }
    }
  });

  describe('SECURE_HSTS_HEADER_INCLUDESUBDOMAINS spelling (BF-49)', function () {
    var KEYS = ['SECURE_HSTS_HEADER_INCLUDESUBDOMAINS', 'SECURE_HSTS_HEADER_INCLUDE_SUBDOMAINS'
      , 'secure_hsts_header_include_subdomains', 'CUSTOMCONNSTR_SECURE_HSTS_HEADER_INCLUDE_SUBDOMAINS'];
    var saved, warnings, originalWarn;

    beforeEach(function () {
      saved = {};
      KEYS.forEach(function (key) { saved[key] = process.env[key]; delete process.env[key]; });
      warnings = [];
      originalWarn = console.warn;
      console.warn = function (message) { warnings.push(String(message)); };
    });

    afterEach(function () {
      console.warn = originalWarn;
      KEYS.forEach(function (key) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      });
    });

    function hstsWarnings () {
      return warnings.filter(function (w) { return w.indexOf('SECURE_HSTS_HEADER_INCLUDE_SUBDOMAINS') > -1; });
    }

    it('says nothing when the underscored name is not set', function () {
      process.env.SECURE_HSTS_HEADER_INCLUDESUBDOMAINS = 'true';
      require('../lib/server/env')().secureHstsHeaderIncludeSubdomains.should.equal(true);
      hstsWarnings().should.eql([]);
    });

    it('warns that the underscored name has no effect, and still does not use it', function () {
      ['SECURE_HSTS_HEADER_INCLUDE_SUBDOMAINS', 'secure_hsts_header_include_subdomains'
        , 'CUSTOMCONNSTR_SECURE_HSTS_HEADER_INCLUDE_SUBDOMAINS'].forEach(function (key) {
        warnings = [];
        process.env[key] = 'true';
        var env = require('../lib/server/env')();
        env.secureHstsHeaderIncludeSubdomains.should.equal(false);
        hstsWarnings().length.should.equal(1, key);
        hstsWarnings()[0].should.match(/has no effect/);
        hstsWarnings()[0].should.match(/SECURE_HSTS_HEADER_INCLUDESUBDOMAINS=false/);
        delete process.env[key];
      });
    });
  });

  describe('HOSTNAME', function () {
    var originalHostname;
    var originalNightscoutHostname;
    var originalContainer;

    beforeEach(function () {
      originalHostname = process.env.HOSTNAME;
      originalNightscoutHostname = process.env.NIGHTSCOUT_HOSTNAME;
      originalContainer = process.env.container;

      delete process.env.HOSTNAME;
      delete process.env.NIGHTSCOUT_HOSTNAME;
      delete process.env.container;
    });

    afterEach(function () {
      if (originalHostname === undefined) {
        delete process.env.HOSTNAME;
      } else {
        process.env.HOSTNAME = originalHostname;
      }

      if (originalNightscoutHostname === undefined) {
        delete process.env.NIGHTSCOUT_HOSTNAME;
      } else {
        process.env.NIGHTSCOUT_HOSTNAME = originalNightscoutHostname;
      }

      if (originalContainer === undefined) {
        delete process.env.container;
      } else {
        process.env.container = originalContainer;
      }
    });

    it('prefers NIGHTSCOUT_HOSTNAME over legacy HOSTNAME', function () {
      process.env.NIGHTSCOUT_HOSTNAME = '0.0.0.0';
      process.env.HOSTNAME = 'legacy-hostname';

      var env = require('../lib/server/env')();

      env.HOSTNAME.should.equal('0.0.0.0');
    });

    it('treats empty NIGHTSCOUT_HOSTNAME as all interfaces', function () {
      process.env.NIGHTSCOUT_HOSTNAME = '';
      process.env.HOSTNAME = 'legacy-hostname';

      var env = require('../lib/server/env')();

      should(env.HOSTNAME).equal(null);
    });

    it('keeps legacy HOSTNAME when explicitly configured outside Docker', function () {
      process.env.HOSTNAME = '127.0.0.1';

      var env = require('../lib/server/env')();

      env.HOSTNAME.should.equal('127.0.0.1');
    });

    it('ignores Docker generated HOSTNAME', function () {
      process.env.container = 'docker';
      process.env.HOSTNAME = os.hostname();

      var env = require('../lib/server/env')();

      should(env.HOSTNAME).equal(null);
    });
  });

  describe( 'DISPLAY_UNITS', function () {
    const MMOL = 'mmol';
    const MGDL = 'mg/dl';
    describe ( 'mmol', function () {
      it( 'mmol => mmol', function () {
        process.env.DISPLAY_UNITS = MMOL;
        var env = require( '../lib/server/env' )();
        env.settings.units.should.equal( MMOL );
        delete process.env.DISPLAY_UNITS;
      } );

      it( 'mmol/l => mmol', function () {
        process.env.DISPLAY_UNITS = 'mmol/l';
        var env = require( '../lib/server/env' )();
        env.settings.units.should.equal( MMOL );
        delete process.env.DISPLAY_UNITS;
      } );

      it( 'mmol/L => mmol', function () {
        process.env.DISPLAY_UNITS = 'mmol/L';
        var env = require( '../lib/server/env' )();
        env.settings.units.should.equal( MMOL );
        delete process.env.DISPLAY_UNITS;
      } );

      it( 'MMOL => mmol', function () {
        process.env.DISPLAY_UNITS = 'MMOL';
        var env = require( '../lib/server/env' )();
        env.settings.units.should.equal( MMOL );
        delete process.env.DISPLAY_UNITS;
      } );
    } );

    describe ( 'mg/dl', function () {
      it( 'mg/dl => mg/dl', function () {
        process.env.DISPLAY_UNITS = MGDL;
        var env = require( '../lib/server/env' )();
        env.settings.units.should.equal( MGDL );
        delete process.env.DISPLAY_UNITS;
      } );

      it( 'mg/dL => mg/dl', function () {
        process.env.DISPLAY_UNITS = 'mg/dL';
        var env = require( '../lib/server/env' )();
        env.settings.units.should.equal( MGDL );
        delete process.env.DISPLAY_UNITS;
      } );

      it( 'MG/DL => mg/dl', function () {
        process.env.DISPLAY_UNITS = 'MG/DL';
        var env = require( '../lib/server/env' )();
        env.settings.units.should.equal( MGDL );
        delete process.env.DISPLAY_UNITS;
      } );

      it( 'mgdl => mg/dl', function () {
        process.env.DISPLAY_UNITS = 'mgdl';
        var env = require( '../lib/server/env' )();
        env.settings.units.should.equal( MGDL );
        delete process.env.DISPLAY_UNITS;
      } );
    } );

    describe ( 'default: mg/dl', function () {
      it( '<random> => mg/dl', function () {
        var random;
        while (!random || random.toLowerCase() === MGDL)
          random = [...Array(~~(Math.random()*20)+1)].map(i=>(~~(Math.random()*36)).toString(36)).join('');

        process.env.DISPLAY_UNITS = random;
        var env = require( '../lib/server/env' )();
        env.settings.units.should.equal( MGDL );
        delete process.env.DISPLAY_UNITS;
      } );

      it( '<null> => mg/dl', function () {
        delete process.env.DISPLAY_UNITS;
        var env = require( '../lib/server/env' )();
        env.settings.units.should.equal( MGDL );
        delete process.env.DISPLAY_UNITS;
      } );
    } );
  } );
})
