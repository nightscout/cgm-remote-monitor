'use strict';

var Storages = require('./storage');
var textAsHtml = require('../utils/html').textAsHtml;

// Inline SVG icons (stroke = currentColor) for the authentication status
const AUTH_ICONS = {
  read: '<path d="M2 14a4 4 0 1 0 8 0 4 4 0 0 0-8 0zM14 14a4 4 0 1 0 8 0 4 4 0 0 0-8 0zM10 14h4M3 11l2-6h3M21 11l-2-6h-3"/>',
  write: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  nowrite: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4zM3 3l18 18"/>',
  token: '<path d="M21 2l-2 2m-7.6 7.6a5 5 0 1 1-7 7 5 5 0 0 1 7-7zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/>',
  role: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z"/>',
  admin: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM9 12l2 2 4-4"/>',
  lock: '<path d="M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4"/>'
};

function authIcon (name) {
  return '<svg class="auth-icon" viewBox="0 0 24 24" aria-hidden="true">' + AUTH_ICONS[name] + '</svg>';
}

function authLine (icon, text) {
  return '<span class="auth-line">' + authIcon(icon) + '<span>' + text + '</span></span>';
}


function canUseSubtleCrypto () {
  return typeof window !== 'undefined'
    && window.crypto
    && window.crypto.subtle
    && typeof window.crypto.subtle.digest === 'function'
    && typeof TextEncoder !== 'undefined';
}

function bytesToHex (bytes) {
  var hex = '';
  for (var i = 0; i < bytes.length; i++) {
    var byteHex = bytes[i].toString(16);
    hex += byteHex.length === 1 ? '0' + byteHex : byteHex;
  }
  return hex;
}

function wordToHex (word) {
  var hex = (word >>> 0).toString(16);
  return '00000000'.slice(hex.length) + hex;
}

function rotateLeft (value, bits) {
  return (value << bits) | (value >>> (32 - bits));
}

function utf8Bytes (value) {
  if (typeof TextEncoder !== 'undefined') {
    return Array.prototype.slice.call(new TextEncoder().encode(value));
  }

  var bytes = [];
  for (var i = 0; i < value.length; i++) {
    var codePoint = value.charCodeAt(i);

    if (codePoint >= 0xD800 && codePoint <= 0xDBFF) {
      var next = value.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        codePoint = 0x10000 + ((codePoint - 0xD800) << 10) + (next - 0xDC00);
        i++;
      } else {
        codePoint = 0xFFFD;
      }
    } else if (codePoint >= 0xDC00 && codePoint <= 0xDFFF) {
      codePoint = 0xFFFD;
    }

    if (codePoint < 0x80) {
      bytes.push(codePoint);
    } else if (codePoint < 0x800) {
      bytes.push(
        0xC0 | (codePoint >> 6)
        , 0x80 | (codePoint & 0x3F)
      );
    } else if (codePoint < 0x10000) {
      bytes.push(
        0xE0 | (codePoint >> 12)
        , 0x80 | ((codePoint >> 6) & 0x3F)
        , 0x80 | (codePoint & 0x3F)
      );
    } else {
      bytes.push(
        0xF0 | (codePoint >> 18)
        , 0x80 | ((codePoint >> 12) & 0x3F)
        , 0x80 | ((codePoint >> 6) & 0x3F)
        , 0x80 | (codePoint & 0x3F)
      );
    }
  }
  return bytes;
}

function sha1Fallback (value) {
  var bytes = utf8Bytes(value);
  var bitLength = bytes.length * 8;

  bytes.push(0x80);
  while ((bytes.length % 64) !== 56) {
    bytes.push(0);
  }

  var bitLengthHigh = Math.floor(bitLength / 0x100000000);
  var bitLengthLow = bitLength >>> 0;
  bytes.push(
    (bitLengthHigh >>> 24) & 0xFF
    , (bitLengthHigh >>> 16) & 0xFF
    , (bitLengthHigh >>> 8) & 0xFF
    , bitLengthHigh & 0xFF
    , (bitLengthLow >>> 24) & 0xFF
    , (bitLengthLow >>> 16) & 0xFF
    , (bitLengthLow >>> 8) & 0xFF
    , bitLengthLow & 0xFF
  );

  var h0 = 0x67452301;
  var h1 = 0xEFCDAB89;
  var h2 = 0x98BADCFE;
  var h3 = 0x10325476;
  var h4 = 0xC3D2E1F0;

  for (var offset = 0; offset < bytes.length; offset += 64) {
    var words = [];
    for (var i = 0; i < 16; i++) {
      var index = offset + (i * 4);
      words[i] = (
        (bytes[index] << 24)
        | (bytes[index + 1] << 16)
        | (bytes[index + 2] << 8)
        | bytes[index + 3]
      );
    }

    for (i = 16; i < 80; i++) {
      words[i] = rotateLeft(words[i - 3] ^ words[i - 8] ^ words[i - 14] ^ words[i - 16], 1);
    }

    var a = h0;
    var b = h1;
    var c = h2;
    var d = h3;
    var e = h4;

    for (i = 0; i < 80; i++) {
      var f;
      var k;

      if (i < 20) {
        f = (b & c) | ((~b) & d);
        k = 0x5A827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ED9EBA1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8F1BBCDC;
      } else {
        f = b ^ c ^ d;
        k = 0xCA62C1D6;
      }

      var temp = (rotateLeft(a, 5) + f + e + k + words[i]) | 0;
      e = d;
      d = c;
      c = rotateLeft(b, 30);
      b = a;
      a = temp;
    }

    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
  }

  return wordToHex(h0) + wordToHex(h1) + wordToHex(h2) + wordToHex(h3) + wordToHex(h4);
}

async function sha1Hex (value) {
  if (canUseSubtleCrypto()) {
    try {
      var encoded = new TextEncoder().encode(value);
      var hashBuffer = await window.crypto.subtle.digest('SHA-1', encoded);
      return bytesToHex(new Uint8Array(hashBuffer));
    } catch (error) {
      console.warn('Falling back to JavaScript SHA-1 implementation:', error);
    }
  }

  return sha1Fallback(value);
}

var hashauth = {
  initialized: false
};

hashauth.init = function init (client, $) {

  hashauth.apisecret = '';
  hashauth.storeapisecret = false;
  hashauth.apisecrethash = null;
  hashauth.authenticated = false;
  hashauth.tokenauthenticated = false;
  hashauth.hasReadPermission = false;
  hashauth.isAdmin = false;
  hashauth.hasWritePermission = false;
  hashauth.permissionlevel = 'NONE';

  hashauth.verifyAuthentication = function verifyAuthentication (next) {
    hashauth.authenticated = false;
    $.ajax({
      method: 'GET'
      , url: '/api/v1/verifyauth?t=' + Date.now() //cache buster
      , headers: client.headers()
    }).done(function verifysuccess (response) {


      var message = response.message;

      if (message.canRead) { hashauth.hasReadPermission = true; }
      if (message.canWrite) { hashauth.hasWritePermission = true; }
      if (message.isAdmin) { hashauth.isAdmin = true; }
      if (message.permissions) { hashauth.permissionlevel = message.permissions; }

      if (message.rolefound == 'FOUND') {
        hashauth.tokenauthenticated = true;
        console.log('Token Authentication passed.');
        next(true);
        return;
      }

      if (response.message === 'OK' || message.message === 'OK') {
        hashauth.authenticated = true;
        console.log('Authentication passed.');
        next(true);
        return;
      }

      console.log('Authentication failed!', response);
      hashauth.removeAuthentication();
      next(false);
      return;

    }).fail(function verifyfail (err) {
      console.log('Authentication failure', err);
      hashauth.removeAuthentication();
      next(false);
    });
  };

  hashauth.injectHtml = function injectHtml () {
    if (!hashauth.injectedHtml) {
      $('#authentication_placeholder').html(hashauth.inlineCode());
      hashauth.injectedHtml = true;
    }
  };

  hashauth.initAuthentication = function initAuthentication (next) {
    hashauth.apisecrethash = hashauth.apisecrethash || Storages.localStorage.get('apisecrethash') || null;
    hashauth.verifyAuthentication(function() {
      hashauth.injectHtml();
      if (next) { next(hashauth.isAuthenticated()); }
    });
    return hashauth;
  };

  hashauth.removeAuthentication = function removeAuthentication (event) {

    Storages.localStorage.remove('apisecrethash');

    if (hashauth.authenticated || hashauth.tokenauthenticated) {
      client.browserUtils.reload();
    }

    // clear everything just in case
    hashauth.apisecret = null;
    hashauth.apisecrethash = null;
    hashauth.authenticated = false;

    if (event) {
      event.preventDefault();
    }
    return false;
  };

  hashauth.requestAuthentication = function requestAuthentication (eventOrNext) {
    var translate = client.translate;
    var modern = client.settings && client.settings.theme === 'modern';
    hashauth.injectHtml();

    var clientWidth = window.innerWidth ||
      document.documentElement.clientWidth ||
      document.body.clientWidth;

    clientWidth = Math.min(400, clientWidth);

    $('#requestauthenticationdialog').dialog({
      width: clientWidth
      , height: modern ? 'auto' : 270
      , dialogClass: modern ? 'modern-auth-dialog' : ''
      , draggable: !modern
      , resizable: !modern
      , closeText: modern ? translate('Close') : ''
      , buttons: [
        {
          id: 'requestauthenticationdialog-btn'
          , text: translate('Authenticate')
          , click: function() {
            var dialog = this;
            hashauth.processSecret($('#apisecret').val(), $('#storeapisecret').is(':checked'), function done (close) {
              if (close) {
                if (eventOrNext && eventOrNext.call) {
                  eventOrNext(true);
                } else {
                  client.afterAuth(true);
                }
                $(dialog).dialog('close');
              } else {
                $('#apisecret').val('').focus();
              }
            });
          }
        }
      ]
      , open: function open () {
        $('#apisecret').off('keyup').on('keyup', function pressed (e) {
          if (e.keyCode === $.ui.keyCode.ENTER) {
            $('#requestauthenticationdialog-btn').trigger('click');
          }
        });
        $('#apisecret').val('').focus();
      }

    });

    if (eventOrNext && eventOrNext.preventDefault) {
      eventOrNext.preventDefault();
    }
    return false;
  };

  hashauth.processSecret = async function processSecret (apisecret, storeapisecret, callback) {
    var translate = client.translate;

    hashauth.apisecret = apisecret;
    hashauth.storeapisecret = storeapisecret;
    if (!hashauth.apisecret || hashauth.apisecret.length < 12) {
      window.alert(translate('Too short API secret'));
      if (callback) {
        callback(false);
      }
    } else {
      try {
        hashauth.apisecrethash = await sha1Hex(hashauth.apisecret);

        hashauth.verifyAuthentication(function(isok) {
          if (isok) {
            if (hashauth.storeapisecret) {
              Storages.localStorage.set('apisecrethash', hashauth.apisecrethash);
              // TODO show dialog first, then reload
              if (hashauth.tokenauthenticated) client.browserUtils.reload();
            }
            hashauth.storedSecretRefused = false;
            $('#authentication_placeholder').html(hashauth.inlineCode());
            if (callback) {
              callback(true);
            }
          } else {
            alert(translate('Wrong API secret'));
            if (callback) {
              callback(false);
            }
          }
        });
      } catch (error) {
        console.error('Error hashing API secret:', error);
        if (callback) {
          callback(false);
        }
      }
    }
  };

  hashauth.authorizationStatus = function authorizationStatus () {
    var translate = client.translate;

    var status;

    if (!hashauth.isAdmin) {
      $('.needsadminaccess').hide();
    } else {
      $('.needsadminaccess').show();
    }

    if (client.updateAdminMenu) client.updateAdminMenu();

    if (client.authorized || hashauth.tokenauthenticated) {
      status = authLine('token', translate('Authorized by token'));
      if (client.authorized && client.authorized.sub) {
        status += authLine('role', translate('Auth role') + ': ' + textAsHtml(client.authorized.sub));
        if (client.authorized.check ? client.authorized.check('*:*:read') : hashauth.hasReadPermission) { status += authLine('read', translate('Data reads enabled')); }
        // A Care Portal subject may add a note without general write access.
        if (client.authorized.check) {
          [
            ['General write access', '*:*:write'],
            ['Add treatments', 'api:treatments:create'],
            ['Edit treatments', 'api:treatments:update'],
            ['Delete treatments', 'api:treatments:delete']
          ].forEach(function (permission) {
            var allowed = client.authorized.check(permission[1]);
            status += authLine(allowed ? 'write' : 'nowrite', translate(permission[0]) + ': ' + translate(allowed ? 'Yes' : 'No'));
          });
        }
      }
      if (hashauth.apisecrethash) {
        status += '<a href="#" onclick="Nightscout.client.hashauth.removeAuthentication(); return false;">(' + translate('Remove stored token') + ')</a>';
      } else {
        status += '<a href="/">(' + translate('view without token') + ')</a>';
      }

    } else if (hashauth.isAuthenticated()) {
      status = authLine('admin', translate('Admin authorized')) + ' <a href="#" onclick="Nightscout.client.hashauth.removeAuthentication(); return false;">(' + translate('Remove') + ')</a>';
    } else {
      status = authLine('lock', translate('Unauthorized')) +
        authLine('read', translate('Reads enabled in default permissions')) +
        ' <a href="#" onclick="Nightscout.client.hashauth.requestAuthentication(); return false;">(' +
        translate('Authenticate') + ')</a>';
    }

    return status;
  };

  hashauth.inlineCode = function inlineCode () {
    var translate = client.translate;
    var status = hashauth.authorizationStatus();
    var refused = hashauth.storedSecretRefused
      ? '<p id="storedsecretrefused">' + translate('The API secret saved in this browser was not accepted by this site and has been removed.') + '</p>'
      : '';

    var html =
      '<div id="requestauthenticationdialog" style="display:none" title="' + translate('Device authentication') + '">' +
      refused +
      '<label for="apisecret">' + translate('Your API secret or token') + ': </label>' +
      '<input type="password" id="apisecret" size="20" style="width: 100%;"/>' +
      '<br>' +
      '<input type="checkbox" id="storeapisecret" /> <label for="storeapisecret">' + translate('Remember this device. (Do not enable this on public computers.)') + '</label>' +
      '</div>' +
      '<div id="authorizationstatus">' + status + '</div>';

    return html;
  };

  hashauth.updateSocketAuth = function updateSocketAuth () {
    // The alarm socket only ever subscribes on connect, so without this an
    // authorization gained (or dropped) in-page would never reach it, and the
    // server would keep this client out of the alarm delivery room until the
    // socket happened to reconnect.
    if (typeof client.subscribeForAlarms === 'function') {
      client.subscribeForAlarms();
    }

    client.socket.emit(
      'authorize'
      , {
        client: 'web'
        , secret: client.authorized && client.authorized.token ? null : client.hashauth.hash()
        , token: client.authorized && client.authorized.token
      }
      , function authCallback (data) {
        if (!data.read && !client.authorized) {
          hashauth.requestAuthentication();
        }
      }
    );
  };

  hashauth.hash = function hash () {
    return hashauth.apisecrethash;
  };

  hashauth.isAuthenticated = function isAuthenticated () {
    return hashauth.authenticated || hashauth.tokenauthenticated;
  };

  hashauth.initialized = true;

  return hashauth;
}

module.exports = hashauth;
