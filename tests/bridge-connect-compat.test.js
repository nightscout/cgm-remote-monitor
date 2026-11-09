'use strict';

var should = require('should');
var compat = require('../lib/server/bridge-connect-compat');

describe('bridge connect compatibility', function () {
  afterEach(function () {
    delete process.env.DEXCOM_BRIDGE_USE_LEGACY;
    delete process.env.CUSTOMCONNSTR_DEXCOM_BRIDGE_USE_LEGACY;
  });

  it('maps legacy bridge credentials to connect dexcomshare', function () {
    var env = {
      extendedSettings: {
        bridge: {
          userName: 'dexcom-user',
          password: 'dexcom-pass',
          server: 'EU'
        }
      }
    };

    var result = compat.applyBridgeToConnectCompatibility(env);

    result.migrated.should.equal(true);
    env.extendedSettings.connect.source.should.equal('dexcomshare');
    env.extendedSettings.connect.shareAccountName.should.equal('dexcom-user');
    env.extendedSettings.connect.sharePassword.should.equal('dexcom-pass');
    env.extendedSettings.connect.shareRegion.should.equal('ous');
  });

  it('preserves explicit connect settings over bridge settings', function () {
    var env = {
      extendedSettings: {
        bridge: {
          userName: 'bridge-user',
          password: 'bridge-pass',
          server: 'EU'
        },
        connect: {
          source: 'dexcomshare',
          shareAccountName: 'connect-user',
          sharePassword: 'connect-pass',
          shareServer: 'custom.share.example'
        }
      }
    };

    compat.applyBridgeToConnectCompatibility(env);

    env.extendedSettings.connect.shareAccountName.should.equal('connect-user');
    env.extendedSettings.connect.sharePassword.should.equal('connect-pass');
    env.extendedSettings.connect.shareServer.should.equal('custom.share.example');
    should.not.exist(env.extendedSettings.connect.shareRegion);
  });

  it('migrates even when the retired legacy override is set', function () {
    var env = {
      extendedSettings: {
        bridge: {
          userName: 'dexcom-user',
          password: 'dexcom-pass'
        }
      }
    };
    process.env.DEXCOM_BRIDGE_USE_LEGACY = 'true';

    var result = compat.applyBridgeToConnectCompatibility(env);

    result.migrated.should.equal(true);
    env.extendedSettings.connect.source.should.equal('dexcomshare');
  });

  it('does not override non-Dexcom connect sources', function () {
    var env = {
      extendedSettings: {
        bridge: {
          userName: 'dexcom-user',
          password: 'dexcom-pass'
        },
        connect: {
          source: 'glooko'
        }
      }
    };

    var result = compat.applyBridgeToConnectCompatibility(env);

    result.migrated.should.equal(false);
    result.error.should.match(/has been removed/);
    result.error.should.not.match(/15\.0\.9/);
    env.extendedSettings.connect.source.should.equal('glooko');
    should.not.exist(env.extendedSettings.connect.sharePassword);
  });
  it('preserves custom server and explicit credentials over repeated migration', function () {
    const env = {extendedSettings: {bridge: {userName:'old-user',password:'old-pass',server:'owned.share.example'},
      connect: {source:'dexcomshare',shareAccountName:'explicit-user',sharePassword:'explicit-pass'}}};
    for (let cycle=0;cycle<2;cycle++) {
      compat.applyBridgeToConnectCompatibility(env).migrated.should.equal(true);
      env.extendedSettings.connect.shareServer.should.equal('owned.share.example');
      env.extendedSettings.connect.shareAccountName.should.equal('explicit-user');
      env.extendedSettings.connect.sharePassword.should.equal('explicit-pass');
    }
  });

  it('does not enable Connect from absent or incomplete bridge credentials', function () {
    for (const bridge of [{}, {userName:'partial'}, {password:'partial'}]) {
      const env={extendedSettings:{bridge}};
      compat.applyBridgeToConnectCompatibility(env).migrated.should.equal(false);
      should.not.exist(env.extendedSettings.connect);
    }
  });

  it('maps the legacy US selector to the real US region over repeated migration', function () {
    const source = require('nightscout-connect/lib/sources/dexcomshare');
    for (const server of ['US', 'us', 'Us']) {
      const env = {extendedSettings: {bridge: {userName: 'owned-user', password: 'owned-password', server}}};
      for (let cycle = 0; cycle < 2; cycle++) {
        compat.applyBridgeToConnectCompatibility(env).migrated.should.equal(true);
        env.extendedSettings.connect.shareRegion.should.equal('us');
        should.not.exist(env.extendedSettings.connect.shareServer);
        source.validate(env.extendedSettings.connect).config.baseURL.should.equal('https://share2.dexcom.com');
      }
    }
  });

  describe('BRIDGE_SERVER mapping', function () {
    function migrate (server) {
      var bridge = { userName: 'dexcom-user', password: 'dexcom-pass' };
      if (server !== undefined) { bridge.server = server; }
      var env = { extendedSettings: { bridge: bridge } };
      compat.applyBridgeToConnectCompatibility(env);
      return env.extendedSettings.connect;
    }

    var cases = [
      [undefined, { shareRegion: 'us' }]
      , ['', { shareRegion: 'us' }]
      , ['US', { shareRegion: 'us' }]
      , ['us', { shareRegion: 'us' }]
      , [' US ', { shareRegion: 'us' }]
      , ['EU', { shareRegion: 'ous' }]
      , ['eu', { shareRegion: 'ous' }]
      , ['ous', { shareRegion: 'ous' }]
      , ['OUS', { shareRegion: 'ous' }]
      , ['share2.dexcom.com', { shareServer: 'share2.dexcom.com' }]
      , ['shareous1.dexcom.com', { shareServer: 'shareous1.dexcom.com' }]
      , ['https://shareous1.dexcom.com/', { shareServer: 'shareous1.dexcom.com' }]
      , ['share.example.test', { shareServer: 'share.example.test' }]
    ];

    cases.forEach(function (c) {
      it('maps BRIDGE_SERVER=' + JSON.stringify(c[0]) + ' to ' + JSON.stringify(c[1]), function () {
        var connect = migrate(c[0]);
        if (c[1].shareRegion) {
          connect.shareRegion.should.equal(c[1].shareRegion);
          should.not.exist(connect.shareServer);
        } else {
          connect.shareServer.should.equal(c[1].shareServer);
          should.not.exist(connect.shareRegion);
        }
      });
    });

    it('never passes a region name through as a hostname', function () {
      ['US', 'us', 'EU', 'ous', 'Us'].forEach(function (name) {
        should.not.exist(migrate(name).shareServer);
      });
    });

    it('keeps an explicit CONNECT_SHARE_REGION over BRIDGE_SERVER', function () {
      var env = {
        extendedSettings: {
          bridge: { userName: 'u', password: 'p', server: 'US' }
          , connect: { source: 'dexcomshare', shareRegion: 'ous' }
        }
      };
      compat.applyBridgeToConnectCompatibility(env);
      env.extendedSettings.connect.shareRegion.should.equal('ous');
      should.not.exist(env.extendedSettings.connect.shareServer);
    });
  });

  describe('CONNECT_* jitter settings', function () {
    var configure = require('../lib/server/env');
    var names = ['ENABLE', 'BRIDGE_USER_NAME', 'BRIDGE_PASSWORD', 'CONNECT_SOURCE'
      , 'CONNECT_SHARE_ACCOUNT_NAME', 'CONNECT_SHARE_PASSWORD'
      , 'CONNECT_START_JITTER_MS', 'CONNECT_INTERVAL_JITTER_MS'
      , 'CUSTOMCONNSTR_CONNECT_START_JITTER_MS', 'connect_interval_jitter_ms'];
    var saved;
    beforeEach(function () {
      saved = {};
      names.forEach(function (name) { saved[name] = process.env[name]; delete process.env[name]; });
    });
    afterEach(function () {
      names.forEach(function (name) {
        if (saved[name] === undefined) { delete process.env[name]; } else { process.env[name] = saved[name]; }
      });
    });

    function bridgeSite (enable) {
      process.env.ENABLE = enable;
      process.env.BRIDGE_USER_NAME = 'fixture-user';
      process.env.BRIDGE_PASSWORD = 'fixture-password';
    }

    it('applies them with ENABLE=bridge only', function () {
      bridgeSite('bridge');
      process.env.CONNECT_START_JITTER_MS = '30000';
      process.env.CONNECT_INTERVAL_JITTER_MS = ' 15000 ';
      process.env.CONNECT_SHARE_ACCOUNT_NAME = 'not-read';
      var env = configure();
      compat.applyBridgeToConnectCompatibility(env).migrated.should.equal(true);
      env.extendedSettings.connect.startJitterMs.should.equal(30000);
      env.extendedSettings.connect.intervalJitterMs.should.equal(15000);
      // only the jitter settings are taken from CONNECT_* for a bridge site
      env.extendedSettings.connect.shareAccountName.should.equal('fixture-user');
    });

    it('reads CUSTOMCONNSTR_ and lowercase spellings', function () {
      bridgeSite('bridge');
      process.env.CUSTOMCONNSTR_CONNECT_START_JITTER_MS = '20000';
      process.env.connect_interval_jitter_ms = '0';
      var env = configure();
      compat.applyBridgeToConnectCompatibility(env);
      env.extendedSettings.connect.startJitterMs.should.equal(20000);
      env.extendedSettings.connect.intervalJitterMs.should.equal(0);
    });

    it('keeps the values read with ENABLE=connect', function () {
      bridgeSite('bridge connect');
      process.env.CONNECT_START_JITTER_MS = '30000';
      process.env.CONNECT_INTERVAL_JITTER_MS = '15000';
      var env = configure();
      env.bridgeConnectJitter = { startJitterMs: 1, intervalJitterMs: 2 };
      compat.applyBridgeToConnectCompatibility(env).migrated.should.equal(true);
      env.extendedSettings.connect.startJitterMs.should.equal(30000);
      env.extendedSettings.connect.intervalJitterMs.should.equal(15000);
    });

    it('keeps explicit connect settings, including 0', function () {
      var env = {
        extendedSettings: {
          bridge: { userName: 'u', password: 'p' }
          , connect: { startJitterMs: 0 }
        }
        , bridgeConnectJitter: { startJitterMs: 30000, intervalJitterMs: 15000 }
      };
      compat.applyBridgeToConnectCompatibility(env);
      env.extendedSettings.connect.startJitterMs.should.equal(0);
      env.extendedSettings.connect.intervalJitterMs.should.equal(15000);
    });

    [undefined, '', 'soon', '30s'].forEach(function (value) {
      it('leaves them unset for ' + JSON.stringify(value), function () {
        bridgeSite('bridge');
        if (value !== undefined) {
          process.env.CONNECT_START_JITTER_MS = value;
          process.env.CONNECT_INTERVAL_JITTER_MS = value;
        }
        var env = configure();
        compat.applyBridgeToConnectCompatibility(env).migrated.should.equal(true);
        should.not.exist(env.extendedSettings.connect.startJitterMs);
        should.not.exist(env.extendedSettings.connect.intervalJitterMs);
      });
    });

    it('does not add them when there is nothing to migrate', function () {
      process.env.ENABLE = 'bridge';
      process.env.BRIDGE_USER_NAME = 'fixture-user';
      process.env.CONNECT_START_JITTER_MS = '30000';
      var env = configure();
      compat.applyBridgeToConnectCompatibility(env).migrated.should.equal(false);
      should.not.exist(env.extendedSettings.connect);
    });

    it('does not add them to another connect source', function () {
      var env = {
        extendedSettings: {
          bridge: { userName: 'u', password: 'p' }
          , connect: { source: 'glooko' }
        }
        , bridgeConnectJitter: { startJitterMs: 30000, intervalJitterMs: 15000 }
      };
      compat.applyBridgeToConnectCompatibility(env).migrated.should.equal(false);
      should.not.exist(env.extendedSettings.connect.startJitterMs);
      should.not.exist(env.extendedSettings.connect.intervalJitterMs);
    });
  });
});
