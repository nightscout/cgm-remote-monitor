'use strict';

var textAsHtml = require('../utils/html').textAsHtml;

// The device-authentication UI's OIDC branches. They load with the sign-in
// client in bundle.oidc.js, so a page without OIDC carries none of them. Every
// branch acts only while client.humanSession exists; otherwise each wrapped
// method is the unchanged legacy one. The page passes no deps; a test passes
// its own storage and window. ./storage is required only when none is given:
// it picks its browser backend once, at first require, so loading it in a
// test process without a window would leave later tests without storage.
module.exports = function install (hashauth, client, $, deps = {}) {
  const storage = deps.storage || require('./storage');
  const win = deps.window || window;
  if (hashauth.humanSessionInstalled) return hashauth;
  hashauth.humanSessionInstalled = true;

  const legacy = {
    verifyAuthentication: hashauth.verifyAuthentication,
    removeAuthentication: hashauth.removeAuthentication,
    processSecret: hashauth.processSecret,
    authorizationStatus: hashauth.authorizationStatus,
    hash: hashauth.hash
  };
  const human = () => client.humanSession;
  const suppresses = () => !!(human() && human().suppressesLegacy());
  const present = () => {
    const h = human();
    return !!(h && (h.state.active || h.state.credentialPresent || h.state.uncertain));
  };
  const redraw = () => $('#authentication_placeholder').html(hashauth.inlineCode());

  hashauth.verifyAuthentication = function verifyAuthentication (next) {
    if (!suppresses()) return legacy.verifyAuthentication.apply(this, arguments);
    hashauth.authenticated = false;
    hashauth.tokenauthenticated = human().state.active;
    hashauth.isAdmin = false;
    hashauth.hasReadPermission = !!client.authorized?.check('api:*:read');
    hashauth.hasWritePermission = !!client.authorized?.check('api:*:create,update,delete');
    hashauth.permissionlevel = 'HUMAN';
    next(hashauth.tokenauthenticated);
  };

  hashauth.removeAuthentication = function removeAuthentication (event) {
    if (!present()) return legacy.removeAuthentication.apply(this, arguments);
    const h = human();
    if (event) event.preventDefault();
    // Explicit sign-out also forgets this browser's dormant legacy material.
    // It never revokes the external device credential itself. Do this before
    // the remote result, so even a manual reload after an outage cannot
    // silently restore an older root/data login in this browser.
    storage.localStorage.remove('apisecrethash');
    hashauth.apisecret = null; hashauth.apisecrethash = null;
    hashauth.authenticated = false; hashauth.tokenauthenticated = false;
    const clean = new URL(win.location.href);
    clean.searchParams.delete('token'); clean.searchParams.delete('secret');
    win.history.replaceState(win.history.state, '', clean.href);
    h.logout().then(function (result) {
      client.authorized = null;
      if (!h.finishLogout(result)) client.browserUtils.reload();
    }).catch(function (error) {
      h.report(error);
      $('#authentication_placeholder').html(hashauth.inlineCode());
    });
    return false;
  };

  hashauth.processSecret = async function processSecret (apisecret, storeapisecret, callback) {
    if (!suppresses()) return legacy.processSecret.apply(this, arguments);
    win.alert(client.translate('Sign out of the human session before using a device secret or token.'));
    if (callback) callback(false);
  };

  hashauth.authorizationStatus = function authorizationStatus () {
    // The legacy function also shows or hides the admin controls.
    const status = legacy.authorizationStatus.apply(this, arguments);
    if (!present()) return status;
    const translate = client.translate;
    const h = human();
    let text = translate(h.state.active ? 'Signed in with identity provider' : 'Human sign-in requires attention');
    if (h.state.active) text += '<br>' + textAsHtml(h.state.session.subject);
    text += '<br><a href="#" onclick="Nightscout.client.hashauth.removeAuthentication(); return false;">' + translate('Sign out') + '</a>';
    if (h.state.credentialPresent) text += ' · <a href="#" onclick="Nightscout.client.hashauth.renewHumanSession(); return false;">' + translate('Renew sign-in') + '</a>';
    return text;
  };

  hashauth.hash = function hash () {
    if (suppresses()) return null;
    return legacy.hash.apply(this, arguments);
  };

  hashauth.autoHeight = () => !!(human() && (human().state.enabled || human().message()));

  hashauth.extraHtml = function extraHtml () {
    const translate = client.translate;
    const h = human();
    const humanError = h && h.message()
      ? '<p role="alert">' + textAsHtml(translate(h.message())) + '</p>' : '';
    const providerLogin = h && h.state.enabled
      ? '<p><a href="#" onclick="Nightscout.client.hashauth.signInHuman(); return false;">' + translate('Sign in with identity provider') + '</a></p>' : '';
    const humanRetry = humanError
      ? '<p><a href="#" onclick="Nightscout.client.hashauth.retryHumanSession(); return false;">' + translate('Retry sign-in check') + '</a></p>' : '';
    return { dialog: humanError + humanRetry + providerLogin, status: providerLogin + humanError + humanRetry };
  };

  function navigateHuman (renewal, event) {
    if (event) event.preventDefault();
    const h = human();
    if (!h) return false;
    (renewal ? h.renew() : h.login()).catch(function (error) {
      h.report(error); redraw();
    });
    return false;
  }
  hashauth.signInHuman = event => navigateHuman(false, event);
  hashauth.renewHumanSession = event => navigateHuman(true, event);
  hashauth.retryHumanSession = function (event) {
    if (event) event.preventDefault();
    const h = human();
    if (!h) return false;
    h.probe().then(function () {
      if (!h.state.unavailable && !h.state.uncertain && (h.state.active || !h.state.credentialPresent)) {
        client.browserUtils.reload();
      } else {
        redraw();
      }
    }, function (error) {
      h.report(error); redraw();
    });
    return false;
  };

  return hashauth;
};
