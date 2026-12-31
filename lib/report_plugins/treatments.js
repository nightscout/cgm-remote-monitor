'use strict';

var moment = window.moment;
var toTextContent = require('../utils/html').toTextContent;
var treatmentTime = require('../client/treatmenttime');
var treatmentGlucose = require('./utils')().treatmentGlucose;
var typedNumber = require('../client-core/typed-number');
var refuseUnclearNumber = require('../client/unclear-number');

var treatments = {
  name: 'treatments'
  , label: 'Treatments'
  , pluginType: 'report'
};

function init() {
  return treatments;
}

module.exports = init;

treatments.html = function html(client) {
  var translate = client.translate;
  var ret =
      '<h2>' + translate('Treatments') + '</h2>'
    + '<b>' + translate('To see this report, press SHOW while in this view') + '</b>'
    + '<div id="meal-captures-report"></div>'
    + '<div id="treatments-report"></div>'
    ;
  ret +=
      '<div id="rp_edittreatmentdialog" style="display:none" title="' + translate('Edit treatment') + '">'
    + '      <label for="rped_eventType">'
    + translate('Event Type')
    + '         <select id="rped_eventType"></select>'
    + '      </label>'
    + '      <fieldset>'
    + '          <legend>' + translate('Glucose Reading') + ' <span id="rped_glucoseUnits"></span></legend>'
    + '          <input type="text" inputmode="decimal" id="rped_glucoseValue" />'
    + '          <label><br>' + translate('Measurement Method') + '<br></label>'
    + '          <input type="radio" name="rp_bginput" id="rped_bgfromsensor"  value="Sensor">'
    + '          <i title="' + translate('BG from CGM') + '" class="icon-chart-line" style="margin-right:0;margin-left:-0.6em;color:lightgreen"></i>'
    + '          <input type="radio" name="rp_bginput" id="rped_bgfrommeter"  value="Finger">'
    + '          <i title="' + translate('BG from meter') + '" class="icon-tint" style="margin-right:0;margin-left:-0.6em;color:red"></i>'
    + '          <input type="radio" name="rp_bginput" id="rped_bgmanual" value="Manual">'
    + '          <i title="' + translate('Manual BG') + '" class="icon-sort-numeric" style="margin-right:0;margin-left:-0.6em;color:blue"></i>'
    + '      </fieldset>'
    + '      <label for="rped_carbsGiven">'
    + translate('Carbs Given')
    + '          <input type="text" inputmode="decimal" pattern="[^\\-]*" id="rped_carbsGiven" placeholder="' + translate('Amount in grams') + '" />'
    + '      </label>'
    + '      <br>'
    + '      <label for="rped_proteinGiven">'
    + translate('Protein')
    + '          <input type="text" inputmode="decimal" pattern="[^\\-]*" id="rped_proteinGiven" placeholder="' + translate('Amount in grams') + '" />'
    + '      </label>'
    + '      <br>'
    + '      <label for="rped_fatGiven">'
    + translate('Fat')
    + '          <input type="text" inputmode="decimal" pattern="[^\\-]*" id="rped_fatGiven" placeholder="' + translate('Amount in grams') + '" />'
    + '      </label>'
    + '      <br>'
    + '      <label for="rped_insulinGiven">'
    + translate('Insulin Given')
    + '          <input type="text" inputmode="decimal" pattern="[^\\-]*" id="rped_insulinGiven" placeholder="' + translate('Amount in units') + '"/>'
    + '      </label>'
    + '      <br>'
    + '      <label for="rped_duration">'
    + translate('Duration')
    + '          <input type="text" inputmode="decimal" pattern="[^\\-]*" id="rped_duration" placeholder="' + translate('Duration in minutes') + '"/>'
    + '      </label>'
    + '      <br>'
    + '      <label for="rped_percent">'
    + translate('Percent')
    + '          <input type="text" inputmode="text" id="rped_percent" placeholder="' + translate('Basal change in %') + '"/>'
    + '      </label>'
    + '      <br>'
    + '      <label for="rped_absolute">'
    + translate('Basal value')
    + '          <input type="text" inputmode="decimal" id="rped_absolute" placeholder="' + translate('Absolute basal value') + '"/>'
    + '      </label>'
    + '      <br>'
    + '      <label for="rped_profile">'
    + translate('Profile')
    + '          <select id="rped_profile" /></select>'
    + '      </label>'
    + '      <br>'
    + '      <label for="rped_adnotes">' + translate('Additional Notes, Comments') + '</label>'
    + '      <textarea id="rped_adnotes" style="width:300px"></textarea><br>'
    + '      <label for="rped_enteredBy" class="left-column extra-space">'
    + translate('Entered By')
    + '        <input type="text" id="rped_enteredBy" value="" />'
    + '      </label>'
    + '      <div id="rp_eventTime">'
    + translate('Event Time')
    + '        <br>'
    + '        <input type="date" id="rped_eventDateValue" class="rp_eventinput"/>'
    + '        <input type="time" id="rped_eventTimeValue" class="rp_eventinput"/>'
    + '     </div>'
    + '   </div>'
    ;

  return ret;
};

treatments.css =
    '.border_bottom td {'
  + '  border-bottom:1pt solid #eee;'
  + '}'
  + '#meal-captures-report {'
  + '  margin:0.6em 0;'
  + '}'
  + '.meal-photo img {'
  + '  display:block;'
  + '  max-width:min(100%, 22rem);'
  + '  max-height:18rem;'
  + '}'
  + '#treatments-report .filterbar {'
  + '  margin:0.6em 0;'
  + '}'
  + '#treatments-report .filterbar select {'
  + '  margin-right:0.8em;'
  + '}'
  + '#treatments-report .filterbar .recordcount {'
  + '  color:#666;'
  + '}'
  ;

// Sentinels for the two dropdown entries that are not themselves an event
// type. The NUL prefix keeps them distinct from any uploader-supplied value.
var ALL_EVENT_TYPES = '\u0000all';
var NO_EVENT_TYPE = '\u0000none';

// Kept across renders so pressing SHOW again preserves the chosen event type.
var selectedEventType = ALL_EVENT_TYPES;

// Keep credentials in a request header. The site's existing CSP allows raster
// previews via data URLs, so photo viewing needs no change to the policy.
const mealCapturesUrl = '/api/v1/meal-captures';
const captureIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function readPhoto (file) {
  return new Promise(function (resolve, reject) {
    const reader = new window.FileReader();
    reader.onload = function () { resolve(reader.result); };
    reader.onerror = function () { reject(reader.error); };
    reader.readAsDataURL(file);
  });
}

function mealPhoto (client, id) {
  if (typeof id !== 'string' || !captureIdPattern.test(id)) return null;

  const translate = client.translate;
  const content = $('<div>').attr('aria-live', 'polite');
  const details = $('<details>').addClass('meal-photo')
    .append($('<summary>').text(translate('View meal photo')), content);
  let loading = false;
  let loaded = false;

  details.on('toggle', async function () {
    if (!this.open || loading || loaded) return;
    loading = true;
    content.text(translate('Loading meal photo'));
    try {
      const response = await window.fetch(mealCapturesUrl + '/' + id + '/photo', {headers: client.headers()});
      if (!response.ok) throw new Error('Meal photo unavailable');
      const photo = await response.blob();
      const type = /^image\/(jpeg|png|webp)$/.exec(photo.type);
      if (!type) throw new Error('Unsupported meal photo type');
      const url = await readPhoto(photo);
      content.empty().append(
        $('<img>').attr({src: url, alt: translate('Meal photo')}),
        $('<a>').attr({href: url, download: id + '.' + type[1]}).text(translate('Download original'))
      );
      loaded = true;
    } catch (_error) {
      content.text(translate('Meal photo unavailable'));
    } finally {
      loading = false;
    }
  });
  return details;
}

function showRecentCaptures (client, profile) {
  const report = $('#meal-captures-report').empty();
  if (!client.hashauth?.isAuthenticated()) return;

  const translate = client.translate;
  const content = $('<div>').attr('aria-live', 'polite');
  const details = $('<details>').append($('<summary>').text(translate('Recent food captures')), content);
  let loading = false;

  details.on('toggle', async function () {
    if (!this.open || loading) return;
    loading = true;
    content.text(translate('Loading food captures'));
    try {
      const response = await window.fetch(mealCapturesUrl, {headers: client.headers()});
      if (!response.ok) throw new Error('Food captures unavailable');
      const captures = await response.json();
      if (!captures.length) {
        content.text(translate('No food captures'));
        return;
      }
      const list = $('<ul>');
      captures.forEach(function (capture) {
        const time = profile.applyTimezone(moment(capture.capturedAt)).format('L LT');
        const item = $('<li>').text(time);
        if (Number.isFinite(capture.foodWeightGrams)) {
          item.append($('<span>').text(' · ' + translate('Food weight') + ' (' + capture.foodWeightGrams + ' g)'));
        }
        item.append(mealPhoto(client, capture.id));
        list.append(item);
      });
      content.empty().append(list);
    } catch (_error) {
      content.text(translate('Food captures unavailable'));
    } finally {
      loading = false;
    }
  });
  report.append(details);
}

treatments.report = function report_treatments(datastorage, sorteddaystoshow, options) {
  var Nightscout = window.Nightscout;
  var client = Nightscout.client;
  var translate = client.translate;
  var report_plugins = Nightscout.report_plugins;
  var profile = client.sbx.data.profile;
  const displayUnits = options.units;
  const unitLabel = displayUnits === 'mmol' ? 'mmol/L' : 'mg/dL';

  function glucoseForDisplay (record) {
    return treatmentGlucose(record, displayUnits, profile);
  }

  function buildConfirmText(data) {
    var text = [
        translate('Delete this treatment?')+'\n'
        , '\n'+translate('Event Type')+': ' + translate(client.careportal.resolveEventName(data.eventType))
    ];

    function pushIf (check, valueText) {
      if (check) {
        text.push(valueText);
      }
    }

    const glucose = glucoseForDisplay(data);
    pushIf(glucose !== '', translate('Blood Glucose') + ': ' + glucose + ' ' + unitLabel);
    pushIf(data.glucoseType, translate('Measurement Method') + ': ' + translate(data.glucoseType));

    [['carbs', 'Carbs Given'], ['protein', 'Protein'], ['fat', 'Fat'], ['insulin', 'Insulin Given'],
      ['duration', 'Duration'], ['percent', 'Percent']].forEach(function amount (field) {
      const value = data[field[0]];
      if (value) text.push(translate(field[1]) + ': ' + value);
    });
    pushIf(!isNaN(data.absolute), translate('Basal value') + ': ' + data.absolute);
    pushIf(data.preBolus, translate('Carb Time') + ': ' + data.preBolus + ' ' + translate('mins'));
    pushIf(data.notes, translate('Notes') + ': ' + data.notes);
    pushIf(data.enteredBy, translate('Entered By') + ': ' + data.enteredBy);

    text.push(translate('Event Time') + ': ' + profile.applyTimezone(moment(data.created_at)).format('L LT'));
    return text.join('\n');
  }

  function deleteTreatment(event) {
    if (!client.hashauth.isAuthenticated()) {
      window.alert(translate('Your device is not authenticated yet'));
      return false;
    }

    var data = JSON.parse($(this).attr('data'));
    var day = $(this).attr('day');

    if (window.confirm(buildConfirmText(data))) {
      $.ajax({
        method: 'DELETE'
      , url: '/api/v1/treatments/' + data._id
      , headers: client.headers()
      }).done(function treatmentDeleted () {
        delete datastorage[day];
        report_plugins.show();
      }).fail(function treatmentDeleteFail (response) {
        console.info('treatment delete failed', response);
        window.alert(translate('Deleting record failed') + '. ' + translate('Status') + ': ' + response.status);
      });
    }
    maybePrevent(event);
    return false;
  }

  const controls = {
    eventType: 'eventType', glucose: 'glucoseValue', carbs: 'carbsGiven',
    protein: 'proteinGiven', fat: 'fatGiven', insulin: 'insulinGiven',
    duration: 'duration', percent: 'percent', absolute: 'absolute',
    profile: 'profile', notes: 'adnotes', enteredBy: 'enteredBy'
  };
  const numericFields = new Set(['glucose', 'carbs', 'protein', 'fat', 'insulin', 'duration', 'percent', 'absolute']);

  function readNumber (name, text) {
    const value = typedNumber(name === 'percent' ? text.replace(/%\s*$/, '') : text, name === 'duration');
    return value === null && text.trim() !== '' ? NaN : value;
  }

  function editorFields (record) {
    const fields = {};
    Object.keys(controls).forEach(function readControl (key) {
      const input = $('#rped_' + controls[key]);
      if (record) input.val(key === 'glucose' ? glucoseForDisplay(record) : record[key] ?? '');
      fields[key] = input.val();
    });
    fields.glucoseType = $('#rp_edittreatmentdialog input[name=rp_bginput]:checked').val();
    return fields;
  }

  function wallTime () {
    return $('#rped_eventDateValue').val() + 'T' + $('#rped_eventTimeValue').val();
  }

  function editedTime (data, initialTime) {
    // v1 derives utcOffset from created_at. A minute-precision input cannot
    // round-trip sub-minute times or distinguish a repeated DST hour.
    const original = moment.parseZone(data.created_at);
    if (Number.isFinite(data.utcOffset)) original.utcOffset(data.utcOffset, false, true);
    const input = wallTime();
    if (!$('#rped_eventTimeValue').val() || !$('#rped_eventDateValue').val()) return null;
    if (input === initialTime) return original;

    // In a repeated hour prefer the occurrence the user was editing.
    const format = 'YYYY-MM-DDTHH:mm';
    const offset = profile.applyTimezone(original.clone()).format('Z');
    let time = profile.applyTimezone(moment.parseZone(input + offset, moment.ISO_8601, true));
    if (time.format(format) !== input) time = profile.parseInTimezone(input);
    if (!time.isValid() || time.format(format) !== input) return null;
    return time.seconds(original.seconds()).milliseconds(original.milliseconds());
  }

  function editTreatment (event) {
    let initial, initialTime;
    var data = JSON.parse($(this).attr('data'));
    var day = $(this).attr('day');    // prepare event list
    $('#rped_eventType').empty();
    client.careportal.events?.forEach(function eachEvent(event) {
      if (event.name.indexOf('Temp Basal') > -1) {
        return;
      }
      $('#rped_eventType').append('<option value="' + event.val+ '">' + translate(event.name) + '</option>');
    });
    $('#rped_eventType').append('<option value="Temp Basal">' + translate('Temp Basal') + '</option>');
    $('#rped_eventType').append('<option value="Bolus Wizard">' + translate('Bolus Wizard') + '</option>');

    var profileSelect = $('#rped_profile').empty();
    profileSelect.append($('<option>').val(''));
    client.profilefunctions.listBasalProfiles().forEach(function (p) {
      profileSelect.append($('<option>').val(p).text(toTextContent(p)));
    });

    $( '#rp_edittreatmentdialog' ).dialog({
        width: 360
      , height: 600
      ,  buttons: [
        { text: translate('Save'),
          class: 'leftButton',
          click: function() {
            if (refuseUnclearNumber($, this, translate, function readEditedField (text, id) {
              const name = Object.keys(controls).find(function (key) { return id === 'rped_' + controls[key]; });
              // Preserve unchanged amounts from existing uploaders.
              return text === initial[name] ? null : readNumber(name, text);
            })) return;

            const time = editedTime(data, initialTime);
            if (!time || !time.isValid()) {
              window.alert(translate('Invalid event time'));
              return;
            }
            if (data.timestamp != null && wallTime() !== initialTime) {
              data.timestamp = typeof data.timestamp === 'number' ? time.valueOf() : time.toISOString();
            }

            // Only apply actual edits. The controls can round converted BG,
            // omit uploader-specific choices or turn missing values into ''.
            const fields = editorFields();
            Object.keys(fields).forEach(function applyEdit (name) {
              if (initial[name] === fields[name]) return;
              const numeric = numericFields.has(name);
              const value = numeric ? readNumber(name, fields[name]) : fields[name];
              if (value === '' || (numeric && value === null)) {
                delete data[name];
              } else {
                if (name === 'glucose') {
                  if (initial.glucose !== '' && value === Number(initial.glucose)) return;
                  data.units = displayUnits;
                }
                data[name] = value;
              }
            });
            delete data.eventTime;
            data.created_at = time.toISOString(true);
            treatmentTime.alignEditedRecord(data, data.created_at);
            $( this ).dialog('close');
            saveTreatmentRecord(data, day, $('#rped_eventDateValue').val());
          }
        },
        { text: translate('Cancel'),
           click: function () { $( this ).dialog('close'); }
        }
      ]
      , open   : function() {
        $(this).parent().css('box-shadow', '20px 20px 20px 0px black');
        $(this).parent().find('.ui-dialog-buttonset'      ).css({'width':'100%','text-align':'right'});
        $(this).parent().find('button:contains("'+translate('Save')+'")').css({'float':'left'});
        $('#rped_glucoseUnits').text('(' + unitLabel + ')');
        $('#rped_glucoseValue').attr('placeholder', translate('Value in') + ' ' + unitLabel)
          .attr('aria-label', translate('Glucose Reading') + ' (' + unitLabel + ')');
        $('#rped_bgfromsensor').prop('checked', data.glucoseType === 'Sensor');
        $('#rped_bgfrommeter').prop('checked', data.glucoseType === 'Finger');
        $('#rped_bgmanual').prop('checked', data.glucoseType === 'Manual');
        var eventTime = profile.applyTimezone(moment(data.created_at));
        $('#rped_eventTimeValue').val(eventTime.format('HH:mm'));
        $('#rped_eventDateValue').val(eventTime.format('YYYY-MM-DD'));
        initial = editorFields(data);
        initialTime = wallTime();
        $('#rped_eventType').focus();
      }

    });

    if (event) {
      event.preventDefault();
    }
    return false;
  }

  function saveTreatmentRecord (data, day, editedDay) {
    if (!client.hashauth.isAuthenticated()) {
      window.alert(translate('Your device is not authenticated yet'));
      return false;
    }

    $.ajax({
      method: 'PUT'
    , url: '/api/v1/treatments/'
    , headers: client.headers()
    , contentType: 'application/json'
    , data: JSON.stringify(data)
    }).done(function treatmentSaved () {
      delete datastorage[day];
      delete datastorage[editedDay];
      report_plugins.show();
    }).fail(function treatmentSaveFail (response) {
      console.info('treatment save failed', response);
      window.alert(translate('Saving record failed') + '. ' + translate('Status') + ': ' + response.status);
    });

    return true;
  }

  function maybePrevent (event) {
    if (event) {
      event.preventDefault();
    }
    return false;
  }

  var icon_remove = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAACrElEQVQ4T42Ty2sTQRzHv5tmk2yyjRNtpfZhL8V6s2KoUNC2XqwgaCsVQcGiFqpHi0c9iRdR/ANE9KR40FIQX4cueKoPaKFoLdSYNtE0abKT1+5s9iW7aUMiHtzTzO7v85md+c6PA4DrHbsPCKIgOWO1pA7dT6YXnXH949SE/F63pqwZtRrO+SCKgjQ5NUV+azpmHj2krMwaJC4c8Erj+/eRyloMMwWFKgbn1nC3ervlK1evkXBLGBZT8SOewotnTylTNLdgeg/pDgZDC2cPHSR8bB22DVC9hFe0SG/H0xFXcHlykjRHRDBWgJcZSCY38Xx2lhqMnRYE34Px/sN9vlQWeoHBAx2yXsRruVAVuFsIBaSJ8+eJGPaBqQV4NROJjTzez89jLBoFn6FgybQL54wS3uTyVDFQ3cL2IYpBv3RhdJSIIQ80tQyv7gEqJvS8AmUlBs7UXPhtjtZgh3UFNYngk86NHCfNAg9dMwHVBPu+CpsVkTXKeJeVG+AGgTOZ3tt6MSKKjy+NjEBjFrR4ElZmA4pdxstMFsyyJu6tZZ7Ux9vwB6EAL50ZGiRECEPPUOixVTRxHlicgSVWxEdZpuZWfNuS2hk48NjwMIkIYZglBnV5Cbqtws/5IaAJmsfCglrEl2y2QeKmEBJ80tixKmxrFpSVr0gV0viQoxho2YUuPohmeFD22PiklLC4ma5JuBvdrfLJI0dJd0s7bM0ES8aR/BXDXGaTskqlL+D3Lwy0tZEePoAd4EA5YF4tYymdonfjmQh3s6dTPjU4SHYGwjAKecSXFyGlM1TdytntE56T+ts7SC/vhw3gm6njc2Kd3vm5Ub1IwQAvnYhGiZpYw1wiWYPrIw7wnBTt7CLOOwdmut14kQQvqt24tfK/utGR6LaF+iRqMf4N/O/8D28HiiCRYqzAAAAAAElFTkSuQmCC';
  var icon_edit = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAABEUlEQVQ4jZ3MMUsCYQDG8ee8IySQbNCLyyEKG/RLNAXicqvQcAeNLrcFLlE0+xHuNpt8wy04rrYm8Q4HQRE56BSC3lSqU1BwCoxM39dnffj9BWyxXvVeEzvtctBwHyRebNu2Nk2lzMlrgJB+qBEeTByiKYpihl+fIO8jTI9PDJEVF1+K2iw+M6PhDuyag4NkQi/c3FkCK5Z3ZbM76qLltpCbn+vXxq0FABsDy9hzPdBvqvtXvvXzrw1swmsDLPjfACteGeDBfwK8+FdgGwwAIgC0ncsjxGRSH/eiPBgAJADY2z8sJ4JBfNBsDqlADVYMANIzKalv/bHaefKsTH9iPFb8ISsGAJym0+Qinz3jQktbAHcxvx3559eSAAAAAElFTkSuQmCC';

  function headerRow () {
    return $('<tr>').css('background','gray')
      .append($('<th>'))
      .append($('<th>').css('width','80px').attr('align','left').append(translate('Time')))
      .append($('<th>').css('width','150px').attr('align','left').append(translate('Event Type')))
      .append($('<th>').css('width','150px').attr('align','left').text(translate('Blood Glucose') + ' (' + unitLabel + ')'))
      .append($('<th>').css('width','50px').attr('align','left').append(translate('Insulin')))
      .append($('<th>').css('width','100px').attr('align','left').append(translate('Carbs/Food/Time')))
      .append($('<th>').css('width','50px').attr('align','left').append(translate('Protein')))
      .append($('<th>').css('width','50px').attr('align','left').append(translate('Fat')))
      .append($('<th>').css('width','50px').attr('align','left').append(translate('Duration')))
      .append($('<th>').css('width','50px').attr('align','left').append(translate('Percent')))
      .append($('<th>').css('width','50px').attr('align','left').append(translate('Basal value')))
      .append($('<th>').css('width','50px').attr('align','left').append(translate('Profile')))
      .append($('<th>').css('width','150px').attr('align','left').append(translate('Entered By')))
      .append($('<th>').css('width','300px').attr('align','left').append(translate('Notes')));
  }

  function dayRow (day) {
    return $('<tr>')
      .append($('<td>').attr('colspan','12').css('background','lightgray')
        .append($('<b>').append(report_plugins.utils.localeDate(day)))
      );
  }

  function treatmentRow (tr, day) {
    var carbs = tr.carbs ? tr.carbs : '';
    carbs += tr.foodType ? ' ' + tr.foodType : '';
    carbs += tr.absorptionTime ? ' ' + (Math.round(tr.absorptionTime / 60.0 * 10) / 10) + 'h' : '';
    var correctionRangeText = '';
    if (tr.correctionRange) {
      var min = tr.correctionRange[0];
      var max = tr.correctionRange[1];

      if (client.settings.units === 'mmol') {
        max = client.utils.roundBGForDisplay(client.utils.scaleMgdl(max));
        min = client.utils.roundBGForDisplay(client.utils.scaleMgdl(min));
      }

      if (tr.correctionRange[0] === tr.correctionRange[1]) {
        correctionRangeText = '' + min;
      } else {
        correctionRangeText = '' + min + ' - ' + max;
      }
    }
    var eventCell = $('<td>');
    if (tr.eventType) {
      eventCell.text(toTextContent(translate(client.careportal.resolveEventName(tr.eventType))));
      if (tr.reason) {
        eventCell.append($('<br>')).append($('<span>').text(toTextContent(tr.reason)));
      }
      if (tr.insulinNeedsScaleFactor) {
        eventCell.append($('<br>')).append($('<span>').text(tr.insulinNeedsScaleFactor * 100 + '%'));
      }
      if (tr.correctionRange) {
        eventCell.append($('<span>').text(' ' + toTextContent(correctionRangeText)));
      }
    }

    const notes = $('<td>').text(toTextContent(tr.notes ? tr.notes : ''));
    if (Number.isFinite(tr.foodWeightGrams) && tr.foodWeightGrams >= 0) {
      notes.append($('<div>').text(translate('Food weight') + ' (' + tr.foodWeightGrams + ' g)'));
    }
    if (client.hashauth?.isAuthenticated()) notes.append(mealPhoto(client, tr.mealCaptureId));

    const glucose = glucoseForDisplay(tr);
    return $('<tr>').addClass('border_bottom')
      .append($('<td>')
        .append($('<img>').addClass('deleteTreatment').css('cursor','pointer').attr('title',translate('Delete record')).attr('src',icon_remove).attr('data',JSON.stringify(tr)).attr('day',day))
        .append('&nbsp;')
        .append($('<img>').addClass('editTreatment').css('cursor','pointer').attr('title',translate('Edit record')).attr('src',icon_edit).attr('data',JSON.stringify(tr)).attr('day',day))
      )
      .append($('<td>').text(profile.applyTimezone(moment(tr.created_at)).format(client.settings.timeFormat === 24 ? 'HH:mm' : 'h:mm A')))
      .append(eventCell)
      .append($('<td>').attr('align','center').text(toTextContent(glucose !== ''
        ? glucose + (tr.glucoseType ? ' (' + translate(tr.glucoseType) + ')' : '')
        : '')))
      .append($('<td>').attr('align','center').text(tr.insulin ? tr.insulin.toFixed(2) : ''))
      .append($('<td>').attr('align','center').text(toTextContent(carbs)))
      .append($('<td>').attr('align','center').text(toTextContent(tr.protein ? tr.protein : '')))
      .append($('<td>').attr('align','center').text(toTextContent(tr.fat ? tr.fat : '')))
      .append($('<td>').attr('align','center').text(tr.duration ? tr.duration.toFixed(0) : ''))
      .append($('<td>').attr('align','center').text(toTextContent(tr.percent ? tr.percent : '')))
      .append($('<td>').attr('align','center').text('absolute' in tr ? tr.absolute.toFixed(2) : ''))
      .append($('<td>').attr('align','center').text(toTextContent(tr.profile ? tr.profile : '')))
      .append($('<td>').text(toTextContent(tr.enteredBy ? tr.enteredBy : '')))
      .append(notes);
  }

  function eventTypeKey (tr) {
    return tr.eventType ? tr.eventType : NO_EVENT_TYPE;
  }

  function eventTypeLabel (key) {
    var label = key === NO_EVENT_TYPE ? translate('(none)') : translate(client.careportal.resolveEventName(key));
    return toTextContent(label);
  }

  // A day is dropped from datastorage once it is only needed for the previous
  // day's treatments, so a filter change on an already rendered table skips it.
  function reportedDays () {
    return sorteddaystoshow.filter(function loaded (day) {
      return datastorage[day] && datastorage[day].treatments;
    });
  }

  // Counted over the days the day filters let through, so the dropdown only
  // ever offers event types that are present in the result.
  function eventTypeCounts () {
    var counts = Object.create(null);
    reportedDays().forEach(function eachDay (day) {
      datastorage[day].treatments.forEach(function eachTreatment (tr) {
        var key = eventTypeKey(tr);
        counts[key] = (counts[key] || 0) + 1;
      });
    });
    return counts;
  }

  function dayTreatments (day) {
    var treatments = [...datastorage[day].treatments];
    if (options.order === report_plugins.consts.ORDER_NEWESTONTOP) {
      treatments.reverse();
    }
    if (selectedEventType !== ALL_EVENT_TYPES) {
      treatments = treatments.filter(function matchesFilter (tr) {
        return eventTypeKey(tr) === selectedEventType;
      });
    }
    return treatments;
  }

  function filterBar (counts, shown, total) {
    var select = $('<select>').attr('id','treatments-eventtype');
    select.append($('<option>').attr('value',ALL_EVENT_TYPES).text(translate('All event types') + ' (' + total + ')'));
    Object.keys(counts).sort(function byLabel (a, b) {
      return eventTypeLabel(a).localeCompare(eventTypeLabel(b));
    }).forEach(function eachType (key) {
      select.append($('<option>').attr('value',key).text(eventTypeLabel(key) + ' (' + counts[key] + ')'));
    });
    select.val(selectedEventType);
    select.change(function onFilterChange () {
      selectedEventType = $(this).val();
      renderTable();
    });

    return $('<div>').addClass('filterbar')
      .append($('<label>').attr('for','treatments-eventtype').text(translate('Event Type') + ': '))
      .append(select)
      .append($('<span>').addClass('recordcount')
        .text(translate('Showing %1 of %2 records', { params: [shown, total] })));
  }

  function renderTable () {
    var counts = eventTypeCounts();
    if (!(selectedEventType in counts)) {
      selectedEventType = ALL_EVENT_TYPES;
    }
    var total = Object.keys(counts).reduce(function sum (acc, key) { return acc + counts[key]; }, 0);
    var shown = selectedEventType === ALL_EVENT_TYPES ? total : counts[selectedEventType];

    var table = $('<table>').append(headerRow());
    reportedDays().forEach(function eachDay (day) {
      var treatments = dayTreatments(day);
      if (!treatments.length) { return; }
      table.append(dayRow(day));
      treatments.forEach(function eachTreatment (tr) {
        table.append(treatmentRow(tr, day));
      });
    });

    $('#treatments-report').empty()
      .append(filterBar(counts, shown, total))
      .append(table);
    $('.deleteTreatment').click(deleteTreatment);
    $('.editTreatment').click(editTreatment);
  }

  showRecentCaptures(client, profile);
  renderTable();
};
