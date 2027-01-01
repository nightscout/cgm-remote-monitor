'use strict';

var browserSettings = require('./browser-settings');
var normalizeDirection = require('../direction-normalizer').normalizeDirection;
var units = require('../units')();
var toTextContent = require('../utils/html').toTextContent;
var client = {};
var latestProperties = {};
var requested = 0, applied = 0;

function appendClockFaceParam ($inner, faceParam) {
  // Clock faces support a fixed set of components and optional sizes from
  // 0-99. Keep DOM-derived face configuration out of HTML, class lists, and
  // CSS unless it matches that complete grammar.
  if (!/^(?:ag|ar|dt|em|nl|sg|tm)[0-9]{0,2}$/.test(faceParam)) {
    return;
  }

  let faceClass = faceParam.substr(0, 2);
  let faceDiv = document.createElement('div');
  faceDiv.className = faceClass;

  let sizeText = faceParam.substr(2);
  let size = Number(sizeText);
  if (sizeText && size > 0) {
    if (faceClass === 'ar') {
      faceDiv.style.height = size + 'vmin';
    } else {
      faceDiv.style.fontSize = size + 'vmin';
    }
  }

  $inner.append(faceDiv);
}

// refused: the saved API secret was refused and removed (BF-223).
client.query = function query (refused) {
  var parts = (location.search || '?').substring(1).split('&');
  var token = '';
  parts.forEach(function(val) {
    if (val.startsWith('token=')) {
      token = val.substring('token='.length);
    }
  });

  var secret = localStorage.getItem('apisecrethash');
  var src = '/api/v2/properties'; // Use precalculated data from the backend

  if (secret) {
    var s = '?secret=' + secret;
    src += s;
  } else if (token) {
    var s2 = '?token=' + token;
    src += s2;
  }

  const sequence = ++requested;
  $.ajax(src, {
    headers: {'Cache-Control': 'no-cache'}
    , error: function gotError (err) {
      if (sequence < applied) return;
      if (err && err.status === 401) {
        applied = sequence;
        latestProperties = {};
        // A saved API secret is sent in preference to the link's token, so
        // one the site refuses would block a valid token link (BF-223).
        // Remove it and ask again; with no secret left this cannot repeat.
        if (secret) {
          localStorage.removeItem('apisecrethash');
          return client.query(true);
        }
        client.showNotAuthorized(refused);
      }
    }
    , success: function gotData (data) {
      // A slow response from an earlier poll must not roll the clock back.
      if (sequence < applied) return;
      applied = sequence;
      $('#authMessage').remove();
      latestProperties = data || {};
      client.render();
    }
  });
};

// A site that denies anonymous reads refuses the clock's requests when the
// page address carries no token. Say so instead of drawing nothing (#7377).
client.showNotAuthorized = function showNotAuthorized (refused) {
  var $message = $('#authMessage');
  if (!$message.length) {
    $message = $('<div id="authMessage"></div>');
    $('#inner').after($message);
  }
  $message.text('Not authorized: ' + (refused
    ? 'the saved API secret was refused and removed'
    : 'open this clock with a token (\u2026?token=\u2026)'));
  $('#inner').hide();
};

client.render = function render () {

  // One bucket can contain several readings from fast uploaders. Keep
  // glucose, age and direction together regardless of their arrival order.
  const entries = latestProperties.bgnow && latestProperties.bgnow.sgvs;
  let rec;
  if (Array.isArray(entries)) entries.forEach(entry => {
    if (entry && Number.isFinite(entry.mills) && (!rec || entry.mills > rec.mills)) rec = entry;
  });
  let deltaDisplayValue;

  if (latestProperties.delta) {
    if (client.unitMismatch) {
      var rawDelta = latestProperties.delta.mgdl;
      var scaledDelta = (client.settings.units === 'mmol') ? units.mgdlToMMOL(rawDelta) : String(rawDelta);
      deltaDisplayValue = (rawDelta >= 0 ? '+' : '') + scaledDelta;
    } else {
      deltaDisplayValue = latestProperties.delta.display;
    }
  }

  let $errorMessage = $('#errorMessage');
  let $inner = $('#inner');

  // If no one measured value found => show "-?-"
  if (!rec) {
    if (!$errorMessage.length) {
      $inner.after('<div id="errorMessage" title="No data found in DB">-?-</div>')
    } else {
      $errorMessage.show();
    }
    $inner.hide();
    return;
  } else {
    $errorMessage.length && $errorMessage.hide();
    $inner.show();
  }

  //Parse face parameters
  let face = String($inner.attr('data-face') || '').toLowerCase();

  // Backward compatible
  if (face === 'clock-color') {
    face = 'c' + (window.serverSettings.settings.showClockLastTime ? 'y' : 'n') + '13-sg35-' + (window.serverSettings.settings.showClockDelta ? 'dt14-' : '') + 'nl-ar25-nl-ag6';
  } else if (face === 'clock') {
    face = 'bn0-sg40';
  } else if (face === 'bgclock') {
    face = 'b' + (window.serverSettings.settings.showClockLastTime ? 'y' : 'n') + '13-sg35-' + (window.serverSettings.settings.showClockDelta ? 'dt14-' : '') + 'nl-ar25-nl-ag6';
  } else if (face === 'config') {
    face = String($inner.attr('data-face-config') || '').toLowerCase();
    $inner.empty();
  }

  let faceParams = face.split('-');
  let bgColor = false;
  let staleMinutes = 13;
  let alwaysShowTime = false;

  let clockCreated = ($inner.children().length > 0);

  for (let param in faceParams) {
    if (param === '0') {
        // verified false positive
      let faceParam = faceParams[param];
      bgColor = (faceParam.substr(0, 1) === 'c'); // do we want colorful background?
      alwaysShowTime = (faceParam.substr(1, 1) === 'y'); // always show "stale time" text?
      staleMinutes = (faceParam.substr(2, 2) - 0 >= 0) ? faceParam.substr(2, 2) : 13; // threshold value (0=never)
    } else if (!clockCreated) {
        // verified false positive
      let faceParam = faceParams[param];
      appendClockFaceParam($inner, faceParam);
    }
  }

  let displayValue = client.unitMismatch
    ? (client.settings.units === 'mmol' ? units.mgdlToMMOL(rec.mgdl) : String(rec.mgdl))
    : rec.scaled;

  // Insert the delta value text.
  $('.dt').text(toTextContent(deltaDisplayValue));

  let bgNum = parseFloat(rec.mgdl);

  // Color background
  if (bgColor) {

    // These are the particular shades of red, yellow, green, and blue.
    let red = 'rgba(213,9,21,1)';
    let yellow = 'rgba(234,168,0,1)';
    let green = 'rgba(134,207,70,1)';
    let blue = 'rgba(78,143,207,1)';

    // Threshold values
    let bgHigh = client.settings.thresholds.bgHigh;
    let bgLow = client.settings.thresholds.bgLow;
    let bgTargetBottom = client.settings.thresholds.bgTargetBottom;
    let bgTargetTop = client.settings.thresholds.bgTargetTop;

    // Threshold background coloring.
    if (bgNum < bgLow) {
      $('body').css('background-color', red);
    }
    if ((bgLow <= bgNum) && (bgNum < bgTargetBottom)) {
      $('body').css('background-color', blue);
    }
    if ((bgTargetBottom <= bgNum) && (bgNum < bgTargetTop)) {
      $('body').css('background-color', green);
    }
    if ((bgTargetTop <= bgNum) && (bgNum < bgHigh)) {
      $('body').css('background-color', yellow);
    }
    if (bgNum >= bgHigh) {
      $('body').css('background-color', red);
    }

  } else {
    $('body').css('background-color', 'black');
  }

  // Time before data considered stale.
  let threshold = 1000 * 60 * staleMinutes;

  var elapsedms = Date.now() - rec.mills;
  let elapsedMins = Math.floor((elapsedms / 1000) / 60);
  let thresholdReached = (elapsedms > threshold) && threshold > 0;

  // Insert the BG value text, toggle stale if necessary.
  $('.sg').toggleClass('stale', thresholdReached).text(toTextContent(displayValue));

  let direction = normalizeDirection(rec.direction);
  let falling = ['FortyFiveDown', 'SingleDown', 'DoubleDown', 'TripleDown'].includes(direction);

  var em;  
  if (thresholdReached) {
    em='🤷';
  } else if (bgNum <= 40) { //2,2
    em='❌';
  } else if (bgNum <= 54) { //3
    em='🥶';
  } else if (bgNum <= 72) { //4
    em='😱';
  } else if (falling && bgNum < client.settings.thresholds.bgTargetBottom) {
    em='😟';
  } else if (bgNum <= 97) {  //5,4
    em='😊';
  } else if (displayValue == '100' || displayValue == '5.5') { //5,5
    em='🦄';
  } else if (bgNum <= 101) { //5,6 
    em='🥇';
  } else if (bgNum <= 108) { //6
    em='😎';
  } else if (bgNum <= 126) { //7
    em='🥳';
  } else if (bgNum <= 144) { //8
    em='🤔';
  } else if (bgNum <= 162) { //9
    em='😳';
  } else if (bgNum <= 180) { //10
    em='😵‍💫';
  } else if (bgNum <= 198) { //11
    em='🎃';
  } else if (bgNum <= 216) { //12
    em='🙀';
  } else if (bgNum <= 234) { //13
    em='🔥';
  } else if (bgNum <= 252) { //14
    em='😬';
  } else if (bgNum <= 270) { //15
    em='😡';
  } else if (bgNum <= 288) { //16
    em='🤬';
  } else if (bgNum <= 306) { //17
    em='🥵';
  } else if (bgNum <= 324) { //18
    em='🫣';
  } else if (bgNum <= 342) { //19
    em='😩';
  } else if (bgNum <= 360) { //20
    em='🤯';
  } else {
    em='👿';
  }
  $('.em').text(em);

  if (thresholdReached || alwaysShowTime) {
    let staleTimeText;
    if (elapsedMins === 0) {
      staleTimeText = 'Just now';
    } else if (elapsedMins === 1) {
      staleTimeText = '1 minute ago';
    } else {
      staleTimeText = elapsedMins + ' minutes ago';
    }

    $('.ag').text(staleTimeText);
  } else {
    $('.ag').text('');
  }

  // Insert the trend arrow.
  let arrow = $('<img alt="arrow">').attr('src', '/images/' + (!direction || direction === 'NOT COMPUTABLE' ? 'NONE' : direction) + '.svg');

  // Restyle body bg
  if (thresholdReached) {
    $('body').css('background-color', 'grey').css('color', 'black');
    $('.ar').css('filter', 'brightness(0%)').html(arrow);
  } else {
    $('body').css('color', bgColor ? 'white' : 'grey');
    $('.ar').css('filter', bgColor ? 'brightness(100%)' : 'brightness(50%)').html(arrow);
  }

  updateClock();

};

function updateClock () {
  let timeDivisor = parseInt(client.settings.timeFormat ? client.settings.timeFormat : 12, 10);
  let today = new Date()
    , h = today.getHours() % timeDivisor;
  if (timeDivisor === 12) {
    h = (h === 0) ? 12 : h; // In the case of 00:xx, change to 12:xx for 12h time
  }
  if (timeDivisor === 24) {
    h = (h < 10) ? ("0" + h) : h; // Pad the hours with a 0 in 24h time
  }
  let m = today.getMinutes();
  if (m < 10) m = "0" + m;
  $('.tm').text(h + ":" + m);
}

// Redraw the last reading received before fetching again, so its age, the
// stale state and the face keep moving while fetches fail or go unanswered.
function refresh () {
  if (latestProperties.bgnow) {
    client.render();
  }
  client.query();
}

client.init = function init () {

  client.settings = browserSettings(client, window.serverSettings, $);
  client.unitMismatch = client.settings.units && window.serverSettings.settings.units &&
    client.settings.units !== window.serverSettings.settings.units;
  client.query();
  setInterval(refresh, 20 * 1000); // update every 20 seconds

  // time update
  setInterval(updateClock, 1000);
};

module.exports = client;
