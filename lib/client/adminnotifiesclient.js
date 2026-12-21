'use strict';

var textAsHtml = require('../utils/html').textAsHtml;
var displaySettings = require('../display-settings');

function init (client, $) {

  var notifies = {};

  client.notifies = notifies;

  notifies.notifies = [];
  notifies.drawer = $('#adminNotifiesDrawer');
  notifies.button = $('#adminnotifies');

  notifies.updateAdminNotifies = function updateAdminNotifies() {

    var src = '/api/v1/adminnotifies?t=' + new Date().getTime();

    $.ajax({
      method: 'GET'
      , url: src
      , headers: client.headers()
    }).done(function success (results) {
      if (results.message) {
        var m = results.message;
        client.notifies.notifies = m.notifies;
        client.notifies.notifyCount = m.notifyCount;
        if (m.notifyCount > 0) {
          notifies.button.show();
        }
      }
      window.setTimeout(notifies.updateAdminNotifies, 1000*60);
    }).fail(function fail () {
      console.error('Failed to load notifies');
      window.setTimeout(notifies.updateAdminNotifies, 1000*60);
    });
  }

  notifies.updateAdminNotifies();

  function wrapmessage(title, message, count, ago, persistent) {
    var modern = Boolean(client.settings) && displaySettings.isResponsive(client.settings);
    let html = modern
      ? '<article class="modern-admin-message"><h3>' + textAsHtml(title) + '</h3><p class="adminNotifyMessage">' + textAsHtml(message) + '</p>'
      : '<hr><p><b>' + textAsHtml(title) + '</b></p><p class="adminNotifyMessage">' + textAsHtml(message) + '</p>';

    let additional = '';

    if (count > 1) additional += client.translate('Event repeated %1 times.', count) + ' ';
    let units = client.translate('minutes');
    if (ago > 60) {
      ago = ago / 60;
      ago = Math.round((ago + Number.EPSILON) * 10) / 10;
      units = client.translate('hours');
    }
    if (ago == 0) { ago = client.translate('less than 1'); }
    if (!persistent && ago) additional += client.translate('Last recorded %1 %2 ago.', ago, units);

    if (additional) html += '<p class="adminNotifyMessageAdditionalInfo">' + textAsHtml(additional) + '</p>'
    return html + (modern ? '</article>' : '');
  }

  notifies.prepare = function prepare() {

    var translate = client.translate;
    var modern = Boolean(client.settings) && displaySettings.isResponsive(client.settings);

    var html = '<div id="adminNotifyContent">';
    if (modern) {
      html = '<div class="modern-drawer-header"><h2 id="modern-admin-notifications-title">' + textAsHtml(translate('Admin notifications')) + '</h2>' +
        '<button type="button" class="modern-drawer-close">×</button></div>' + html;
      notifies.drawer.attr({role: 'region', 'aria-labelledby': 'modern-admin-notifications-title'});
    }
    var messages = client.notifies.notifies;
    var messageCount = client.notifies.notifyCount;

    if (messages && messages.length > 0) {
      html += '<p><b>' + translate('You have administration messages') + '</b></p>';
      for(var i = 0 ; i < messages.length; i++) {
          // verified false positive
        var m = messages[i];
        const ago = Math.round((Date.now() - m.lastRecorded) / 60000);
        html += wrapmessage(translate(m.title), translate(m.message), m.count, ago, m.persistent);
      }
    } else {
      if (messageCount > 0) {
        html = (modern ? html : '') + wrapmessage(translate('Admin messages in queue'), translate('Please sign in using the API_SECRET to see your administration messages'));
      } else {
        html = (modern ? html : '') + wrapmessage(translate('Queue empty'), translate('There are no admin messages in queue'));
      }
    }
    html += modern ? '</div>' : '<hr></div>';
    notifies.drawer.html(html);
    if (modern) notifies.drawer.find('.modern-drawer-close').attr('aria-label', translate('Close'));
  }

  function maybePrevent (event) {
    if (event) {
      event.preventDefault();
    }
  }

  notifies.toggleDrawer = function toggleDrawer (event) {
    client.browserUtils.toggleDrawer('#adminNotifiesDrawer', notifies.prepare);
    maybePrevent(event);
  };

  notifies.button.click(notifies.toggleDrawer);
  notifies.drawer.on('click', '.modern-drawer-close', function () {
    client.browserUtils.closeLastOpenedDrawer();
    notifies.button.trigger('focus');
  });
  notifies.button.css('color','red');

  return notifies;

}

module.exports = init;
