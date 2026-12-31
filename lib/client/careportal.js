'use strict';

var times = require('../times');
var consts = require('../constants');
var Storages = require('js-storage');
var uuid = require('uuid');
var parseDuration = require('../client-core/careportal/duration');

// Pure logic extracted in Track 2 / Phase 5a (see lib/client-core/careportal/).
// The adapter still owns DOM I/O (jQuery, ajax, alerts); these modules own
// shape transforms, validation, and confirm-text construction.
var coreValidate = require('../client-core/careportal/validate');
var coreResolveEventName = require('../client-core/careportal/resolve-event-name');
var coreBuildConfirmText = require('../client-core/careportal/confirm-text');
var coreNormalizeTreatment = require('../client-core/careportal/normalize-treatment');
var coreEventTypes = require('../client-core/careportal/event-types');
var quickEvents = require('../client-core/careportal/quick-events');
var typedNumber = require('../client-core/typed-number');
var refuseUnclearNumber = require('./unclear-number');
var toTextContent = require('../utils/html').toTextContent;

const FOOD_DETAIL_EVENTS = new Set(['Note', 'Meal Bolus', 'Snack Bolus', 'Carb Correction', 'Combo Bolus']);
const MEAL_PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_MEAL_PHOTO_SIZE = 8 * 1024 * 1024;


/**
 * @typedef {Object} Reason
 * @property {string} name - The name of the reason
 * @property {number} [targetTop] - Optional target top value
 * @property {number} [targetBottom] - Optional target bottom value
 * @property {number} [duration] - Optional duration value
 */

/**
 * @typedef {Object} EventMatrix
 * @property {Reason[]} [reasons] - Array of possible reasons for this event type
 */

/** @type {Object.<string, EventMatrix>} */
var inputMatrix = {};

function init (client, $) {
  var careportal = {};

  var translate = client.translate;
  var storage = Storages.localStorage;
  var units = client.settings.units;
  var treatmentPending = false;
  var mealPhotoDraft;

  var eventTime = $('#eventTimeValue');
  var eventDate = $('#eventDateValue');

  function setDateAndTime (time) {
    time = time || client.ctx.moment();
    eventDate.val(time.format('YYYY-MM-DD'));
    eventTime.val(time.format('HH:mm'));
  }

  function mergeDateAndTime () {
    return client.utils.mergeInputTime(eventTime.val(), eventDate.val());
  }

  function updateTime (ele, time) {
    ele.attr('oldminutes', time.minutes());
    ele.attr('oldhours', time.hours());
  }

  function maybePrevent (event) {
    if (event) {
      event.preventDefault();
    }
  }

  var submitHooks = {};

  function refreshEventTypes() {
    careportal.allEventTypes = client.plugins.getAllEventTypes(client.sbx);

    // Pure shape transforms moved to lib/client-core/careportal/event-types
    // (Track 2 / Phase 5a). Adapter still owns the plugin lookup.
    careportal.events = coreEventTypes.buildEvents(careportal.allEventTypes);
    inputMatrix = coreEventTypes.buildInputMatrix(careportal.allEventTypes);
    submitHooks = coreEventTypes.buildSubmitHooks(careportal.allEventTypes);
  }

  refreshEventTypes();

  function displayType (enabled) {
    return enabled ? '' : 'none';
  }

  function filterBasalInputs () {
    var eventType = $('#eventType').val();
    if (!Object.prototype.hasOwnProperty.call(inputMatrix, eventType)) return;
    /* eslint-disable-next-line security/detect-object-injection */
    var eventInputs = inputMatrix[eventType];
    $('#percentLabel').css('display', displayType(eventInputs.percent && $('#absolute').val() === ''));
    $('#absoluteLabel').css('display', displayType(eventInputs.absolute && $('#percent').val() === ''));
  }

  careportal.filterInputs = function filterInputs (event) {
    var eventType = $('#eventType').val();

    function resetIfHidden (visible, id) {
      if (!visible) {
        $(id).val('');
      }
    }

    // validate the eventType input - should never hit this but bail if we do
    if (!Object.prototype.hasOwnProperty.call(inputMatrix, eventType)) {
      maybePrevent(event);
      return;
    }

    /* eslint-disable security/detect-object-injection */ // verified false positive by check above
    var reasons = inputMatrix[eventType]['reasons'];
    $('#reasonLabel').css('display', displayType(reasons && reasons.length > 0));
    $('#targets').css('display', displayType(inputMatrix[eventType]['targets']));

    $('#otpLabel').css('display', displayType(inputMatrix[eventType]['otp']));
    $('#remoteCarbsLabel').css('display', displayType(inputMatrix[eventType]['remoteCarbs']));
    $('#remoteAbsorptionLabel').css('display', displayType(inputMatrix[eventType]['remoteAbsorption']));
    $('#remoteBolusLabel').css('display', displayType(inputMatrix[eventType]['remoteBolus']));

    $('#bg').css('display', displayType(inputMatrix[eventType]['bg']));
    $('#insulinGivenLabel').css('display', displayType(inputMatrix[eventType]['insulin']));

    $('#carbsGivenLabel').css('display', displayType(inputMatrix[eventType]['carbs']));
    $('#proteinGivenLabel').css('display', displayType(inputMatrix[eventType]['protein']));
    $('#fatGivenLabel').css('display', displayType(inputMatrix[eventType]['fat']));

    var showFoodDetails = FOOD_DETAIL_EVENTS.has(eventType);
    $('#mealFoodDetails').prop('hidden', !showFoodDetails);
    if (!showFoodDetails) resetFoodDetails();

    $('#sensorInfo').css('display', displayType(inputMatrix[eventType]['sensor']));

    $('#durationLabel').css('display', displayType(inputMatrix[eventType]['duration']));
    filterBasalInputs();
    $('#profileLabel').css('display', displayType(inputMatrix[eventType]['profile']));
    $('#preBolusLabel').css('display', displayType(inputMatrix[eventType]['prebolus']));
    $('#insulinSplitLabel').css('display', displayType(inputMatrix[eventType]['split']));
    $('#reason').empty();

    // Only add reason options if we have valid reasons
    if (reasons && Array.isArray(reasons) && reasons.length > 0) {
      reasons.forEach(function eachReason (reason) {
        if (reason && reason.name) {
          $('#reason').append(
            $('<option>')
              .val(toTextContent(reason.name))
              .text(toTextContent(translate(reason.displayName || reason.name)))
          );
        }
      });
    }
    careportal.reasonable();

    resetIfHidden(inputMatrix[eventType]['otp'], '#otp');
    resetIfHidden(inputMatrix[eventType]['remoteCarbs'], '#remoteCarbs');
    resetIfHidden(inputMatrix[eventType]['remoteAbsorption'], '#remoteAbsorption');
    resetIfHidden(inputMatrix[eventType]['remoteBolus'], '#remoteBolus');

    if (!inputMatrix[eventType]['bg'] && Number.isNaN(typedNumber($('#glucoseValue').val()))) {
      $('#glucoseValue').val('');
    }
    resetIfHidden(inputMatrix[eventType]['insulin'], '#insulinGiven');
    resetIfHidden(inputMatrix[eventType]['carbs'], '#carbsGiven');
    resetIfHidden(inputMatrix[eventType]['protein'], '#proteinGiven');
    resetIfHidden(inputMatrix[eventType]['fat'], '#fatGiven');
    resetIfHidden(inputMatrix[eventType]['sensor'], '#sensorCode');
    resetIfHidden(inputMatrix[eventType]['sensor'], '#transmitterId');
    resetIfHidden(inputMatrix[eventType]['duration'], '#duration');
    resetIfHidden(inputMatrix[eventType]['absolute'], '#absolute');
    resetIfHidden(inputMatrix[eventType]['percent'], '#percent');
    resetIfHidden(inputMatrix[eventType]['prebolus'], '#preBolus');
    resetIfHidden(inputMatrix[eventType]['split'], '#insulinSplitNow');
    resetIfHidden(inputMatrix[eventType]['split'], '#insulinSplitExt');
    /* eslint-enable security/detect-object-injection */ // verified false positive

    maybePrevent(event);
  };
  careportal.reasonable = function reasonable () {
    var eventType = $('#eventType').val();
    var reasons = [];

    // validate the eventType input before getting the reasons list
    if (Object.prototype.hasOwnProperty.call(inputMatrix, eventType) &&
        inputMatrix[eventType] &&
        Array.isArray(inputMatrix[eventType]['reasons'])) {
      reasons = inputMatrix[eventType]['reasons'];
    }

    var selected = $('#reason').val();

    // Skip if we have no valid reasons array
    if (!Array.isArray(reasons)) return;

    var reason = reasons.length > 0 ? reasons.find(r => r && r.name === selected) : null;

    // Reset fields if no valid reason is found
    if (!reason) {
      $('#targetTop').val('');
      $('#targetBottom').val('');
      $('#duration').val('');
      return;
    }

    // Only set values if they exist on the reason object
    if (reason.targetTop) {
      $('#targetTop').val(reason.targetTop);
    } else {
      $('#targetTop').val('');
    }

    if (reason.targetBottom) {
      $('#targetBottom').val(reason.targetBottom);
    } else {
      $('#targetBottom').val('');
    }

    if (reason.duration) {
      $('#duration').val(reason.duration);
    } else {
      $('#duration').val('');
    }
  };

  careportal.prepareEvents = function prepareEvents () {
    $('#eventType').empty();
    careportal.events?.forEach(function eachEvent (event) {
      $('#eventType').append(
        $('<option>')
          .val(toTextContent(event.val))
          .text(toTextContent(translate(event.name)))
      );
    });
    $('#eventType').change(careportal.filterInputs);
    $('#reason').change(careportal.reasonable);
    $('#percent, #absolute').on('input', filterBasalInputs);
    $('#insulinSplitNow').on('input', careportal.adjustSplit);
    $('#insulinSplitExt').on('input', careportal.adjustSplit);

    // Only call filterInputs if there are events and an event type is selected
    if (careportal.events?.length > 0) {
      // Set default event type if none selected
      if (!$('#eventType').val()) {
        $('#eventType').val(careportal.events[0].val);
      }
      careportal.filterInputs();
    }
    careportal.adjustSplit();
  };

  careportal.adjustSplit = function adjustSplit (event) {
    if ($(this).attr('id') === 'insulinSplitNow') {
      var nowval = parseInt($('#insulinSplitNow').val()) || 0;
      $('#insulinSplitExt').val(100 - nowval);
      $('#insulinSplitNow').val(nowval);
    } else {
      var extval = parseInt($('#insulinSplitExt').val()) || 0;
      $('#insulinSplitNow').val(100 - extval);
      $('#insulinSplitExt').val(extval);
    }

    maybePrevent(event);
  };

  careportal.resolveEventName = function resolveEventName (value) {
    return coreResolveEventName(value, careportal.events);
  };

  function clearPhotoInput () {
    $('#mealPhoto').val('');
    $('#removeMealPhoto').prop('hidden', true);
  }

  function resetFoodDetails () {
    $('#foodWeightGrams').val('');
    clearPhotoInput();
    mealPhotoDraft = undefined;
  }

  careportal.prepare = function prepare () {
    refreshEventTypes();

    var profileSelect = $('#profile').empty();
    client.profilefunctions.listBasalProfiles().forEach(function(p) {
      profileSelect.append($('<option>').val(p).text(toTextContent(p)));
    });
    careportal.prepareEvents();
    $('#eventType').val('<none>');
    $('#glucoseValue').val('').attr('placeholder', translate('Value in') + ' ' + client.settings.units);
    $('#meter').prop('checked', true);

    $('#otp').val('');
    $('#remoteCarbs').val('');
    $('#remoteAbsorption').val('');
    $('#remoteBolus').val('');

    $('#carbsGiven').val('');
    $('#proteinGiven').val('');
    $('#fatGiven').val('');
    $('#sensorCode').val('');
    $('#transmitterId').val('');
    $('#insulinGiven').val('');
    $('#duration').val('');
    $('#percent').val('');
    $('#absolute').val('');
    $('#profile').val(client.profilefunctions.activeProfileToTime());
    $('#preBolus').val(0);
    $('#notes').val('');
    $('#mealFoodDetails').prop('hidden', true);
    resetFoodDetails();
    $('#enteredBy').val(client.authorized ? client.authorized.sub : storage.get('enteredBy') || '');
    $('#nowtime').prop('checked', true);
    setDateAndTime();
  };
  function readField (text, id) {
    if (id === 'duration') {
      var plainMinutes = typedNumber(text, true);
      if (!Number.isNaN(plainMinutes)) return plainMinutes;
      var minutes = times.msecs(parseDuration(text)).mins;
      return minutes === 0 || minutes >= 1 ? minutes : NaN;
    }
    if (id === 'percent' && /%\s*$/.test(text)) {
      return typedNumber(text.replace(/%\s*$/, '')) ?? NaN;
    }
    return typedNumber(text, id === 'foodWeightGrams');
  }

  function gatherData () {
    // DOM I/O: read every form value into a plain `raw` object,
    // then hand off to the pure normalizer in
    // lib/client-core/careportal/normalize-treatment (Track 2 / Phase 5a).
    var eventType = $('#eventType').val();
    var duration = readField($('#duration').val(), 'duration');

    function decimal (id) {
      return String(readField($(id).val(), id.slice(1)) ?? '');
    }

    var raw = {
      enteredBy: $('#enteredBy').val()
      , eventType: eventType
      , otp: $('#otp').val()
      , remoteCarbs: decimal('#remoteCarbs')
      , remoteAbsorption: decimal('#remoteAbsorption')
      , remoteBolus: decimal('#remoteBolus')
      , glucose: decimal('#glucoseValue')
      , reason: $('#reason').val()
      , targetTop: decimal('#targetTop')
      , targetBottom: decimal('#targetBottom')
      , glucoseType: $('#treatment-form').find('input[name=glucoseType]:checked').val()
      , carbs: decimal('#carbsGiven')
      , protein: decimal('#proteinGiven')
      , fat: decimal('#fatGiven')
      , sensorCode: $('#sensorCode').val()
      , transmitterId: $('#transmitterId').val()
      , insulin: decimal('#insulinGiven')
      , duration: duration ?? ''
      , percent: decimal('#percent')
      , profile: $('#profile').val()
      , preBolus: $('#preBolus').val()
      , notes: $('#notes').val()
      , units: client.settings.units
      , absoluteRaw: decimal('#absolute')
      , splitNowRaw: $('#insulinSplitNow').val()
      , splitExtRaw: $('#insulinSplitExt').val()
    };

    if ($('#othertime').is(':checked')) {
      raw.eventTime = mergeDateAndTime().toDate();
    }

    return coreNormalizeTreatment(raw, {
      units: units
      , MMOL_TO_MGDL: consts.MMOL_TO_MGDL
      , inputMatrix: inputMatrix
    });
  }

  careportal.save = function save (event) {
    maybePrevent(event);
    if (treatmentPending || refuseUnclearNumber($, '#treatment-form', translate, readField)) return;

    const data = gatherData();
    let file;
    if (FOOD_DETAIL_EVENTS.has(data.eventType)) {
      const weight = readField($('#foodWeightGrams').val(), 'foodWeightGrams');
      if (weight < 0) {
        alert(translate('Food weight must be zero or greater'));
        $('#foodWeightGrams').focus();
        return;
      }
      if (weight !== null) data.foodWeightGrams = weight;

      file = $('#mealPhoto')[0]?.files[0];
      if (file && (!MEAL_PHOTO_TYPES.has(file.type) || !file.size || file.size > MAX_MEAL_PHOTO_SIZE)) {
        alert(translate('Choose a JPEG, PNG, or WebP image up to 8 MiB'));
        return;
      }
    }
    confirmPost(data, file);
  };

  function setTreatmentPending (pending) {
    treatmentPending = pending;
    $('#treatmentDrawer button').prop('disabled', pending);
  }

  careportal.saveQuickEvent = function saveQuickEvent (event) {
    maybePrevent(event);
    if (treatmentPending) return;
    var enteredBy = client.authorized ? client.authorized.sub : $('#enteredBy').val() || storage.get('enteredBy') || '';
    var data = quickEvents.buildTreatments($(this).attr('data-quick-event'), client.ctx.moment().toDate(), enteredBy, client.settings.units);
    if (!data) return;

    setTreatmentPending(true);
    $.ajax({
      method: 'POST'
      , url: '/api/v1/treatments/'
      , headers: client.headers()
      , contentType: 'application/json'
      , data: JSON.stringify(data)
    }).done(function () {
      storage.set('enteredBy', enteredBy);
      client.browserUtils.closeDrawer('#treatmentDrawer');
    }).fail(function (response) {
      alert(translate('Entering record failed') + '. ' + translate('Status') + ': ' + response.status);
    }).always(function () {
      setTreatmentPending(false);
    });
  };

  function validateData (data) {
    return coreValidate(data, { units: units, MMOL_TO_MGDL: consts.MMOL_TO_MGDL });
  }

  function buildConfirmText (data, file) {
    var text = coreBuildConfirmText(data, {
      translate: translate
      , units: units
      , resolveEventName: careportal.resolveEventName
      , MMOL_TO_MGDL: consts.MMOL_TO_MGDL
    });
    if (data.foodWeightGrams !== undefined) text += '\n' + translate('Food weight (g)') + ': ' + data.foodWeightGrams;
    if (file) text += '\n' + translate('Meal photo') + ': ' + file.name;
    return text;
  }

  function confirmPost (data, file) {

    const validation = validateData(data);

    if (!validation.allOk) {

      let messages = "";

      validation.messages.forEach(function(m) {
        messages += translate(m) + "\n";
      });

      window.alert(messages);
    } else {
      if (window.confirm(buildConfirmText(data, file))) {
        var submitHook = submitHooks[data.eventType];
        if (submitHook) {
          submitHook(client, data, function (error) {
            if (error) {
              console.log("submit error = ", error);
              alert(translate('Error') + ': ' + error);
            } else {
              client.browserUtils.closeDrawer('#treatmentDrawer');
            }
          });
        } else if (file) {
          uploadPhotoAndPostTreatment(data, file);
        } else if (data.foodWeightGrams !== undefined) {
          setTreatmentPending(true);
          postTreatment(data, true).always(function () { setTreatmentPending(false); });
        } else {
          postTreatment(data);
        }
      }
    }
  }

  function uploadPhotoAndPostTreatment (data, file) {
    var headers = client.headers();
    if (data.foodWeightGrams !== undefined) {
      headers = Object.assign({}, headers, { 'X-Food-Weight-Grams': String(data.foodWeightGrams) });
    }
    if (!mealPhotoDraft || mealPhotoDraft.file !== file || mealPhotoDraft.foodWeightGrams !== data.foodWeightGrams) {
      mealPhotoDraft = {
        file: file
        , foodWeightGrams: data.foodWeightGrams
        , id: uuid.v4()
        , treatmentIdentifier: mealPhotoDraft?.treatmentIdentifier || uuid.v4()
      };
    }
    const draft = mealPhotoDraft;

    setTreatmentPending(true);
    $('#treatment-form > fieldset').prop('disabled', true);

    function finishUpload () {
      $('#treatment-form > fieldset').prop('disabled', false);
      setTreatmentPending(false);
    }

    function uploadFailed (response) {
      finishUpload();
      alert(translate('Meal photo upload failed') + (response?.status ? '. ' + translate('Status') + ': ' + response.status : ''));
    }

    $.ajax({
      method: 'PUT'
      , url: '/api/v1/meal-captures/' + draft.id
      , headers: headers
      , contentType: file.type
      , dataType: 'json'
      , processData: false
      , data: file
    }).done(function (capture) {
      if (capture?.id !== draft.id) {
        uploadFailed();
        return;
      }
      data.mealCaptureId = draft.id;
      // The treatment may already exist if its first response was lost.
      data.identifier = draft.treatmentIdentifier;
      postTreatment(data, true).always(finishUpload);
    }).fail(uploadFailed);
  }

  function postTreatment (data, hasFoodDetails) {
    if (data.eventType === 'Combo Bolus') {
      data.enteredinsulin = data.insulin;
      data.insulin = data.enteredinsulin * data.splitNow / 100;
      data.relative = data.enteredinsulin * data.splitExt / 100 / data.duration * 60;
    }

    var request = {
      method: 'POST'
      , url: '/api/v1/treatments/'
      , headers: client.headers()
      , data: data
    };
    if (hasFoodDetails) {
      request.contentType = 'application/json';
      request.data = JSON.stringify(data);
    }

    var save = $.ajax(request).done(function treatmentSaved (response) {
      console.info('treatment saved', response);
      if (hasFoodDetails) finishSave();
    }).fail(function treatmentSaveFail (response) {
      console.info('treatment saved', response);
      alert(translate('Entering record failed') + '. ' + translate('Status') + ': ' + response.status);
    });

    function finishSave () {
      storage.set('enteredBy', data.enteredBy);
      client.browserUtils.closeDrawer('#treatmentDrawer');
    }

    if (!hasFoodDetails) finishSave();
    return save;
  }

  careportal.dateTimeFocus = function dateTimeFocus (event) {
    $('#othertime').prop('checked', true);
    updateTime($(this), mergeDateAndTime());
    maybePrevent(event);
  };

  careportal.dateTimeChange = function dateTimeChange (event) {
    $('#othertime').prop('checked', true);

    // Can't decipher why the following logic was in place
    // and it's now bugging out and resetting any date set manually
    // so I'm disabling this
    /*
    var ele = $(this);
    var merged = mergeDateAndTime();

    if (ele.attr('oldminutes') === '59' && merged.minutes() === 0) {
      merged.add(1, 'hours');
    }
    if (ele.attr('oldminutes') === '0' && merged.minutes() === 59) {
      merged.add(-1, 'hours');
    }

    setDateAndTime(merged);
    updateTime(ele, merged);
    */

    maybePrevent(event);
  };

  careportal.eventTimeTypeChange = function eventTimeTypeChange (event) {
    if ($('#othertime').is(':checked')) {
      eventTime.focus();
    } else {
      setDateAndTime();
    }
    maybePrevent(event);
  };

  careportal.toggleDrawer = function toggleDrawer (event) {
    maybePrevent(event);
    if (!treatmentPending) client.browserUtils.toggleDrawer('#treatmentDrawer', careportal.prepare);
  };

  $('#treatmentDrawerToggle').click(careportal.toggleDrawer);
  $('#treatmentSubmit').click(careportal.save);
  $('#mealPhoto').change(function () { $('#removeMealPhoto').prop('hidden', !this.files.length); });
  $('#removeMealPhoto').click(clearPhotoInput);
  quickEvents.presets.forEach(function (preset) {
    $('#quickEventButtons').append(
      $('<button>').attr('type', 'button').attr('data-quick-event', preset.id)
        .append($('<span>').text(translate(preset.name)))
        .append($('<small>').text(translate(preset.detail)))
        .click(careportal.saveQuickEvent)
    );
  });
  $('#eventTime').find('input:radio').change(careportal.eventTimeTypeChange);

  $('.eventinput').focus(careportal.dateTimeFocus).change(careportal.dateTimeChange);

  return careportal;
}

module.exports = init;
