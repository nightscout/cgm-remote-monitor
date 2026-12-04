'use strict';

var moment = window.moment;
var toTextContent = require('../utils/html').toTextContent;
var treatmentTime = require('../client/treatmenttime');
const consts = require('../constants');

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
    + '<div id="treatments-report"></div>'
    ;
  ret +=
      '<div id="rp_edittreatmentdialog" style="display:none" title="' + translate('Edit treatment') + '">'
    + '      <label for="rped_eventType">'
    + translate('Event Type')
    + '         <select id="rped_eventType"></select>'
    + '      </label>'
    + '      <fieldset>'
    + '          <legend>' + translate('Glucose Reading') + '</legend>'
    + '          <input type="number" step="any" id="rped_glucoseValue" />'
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
    + '          <input type="number" step="any" min="0" id="rped_carbsGiven" placeholder="' + translate('Amount in grams') + '" />'
    + '      </label>'
    + '      <br>'
    + '      <label for="rped_proteinGiven">'
    + translate('Protein')
    + '          <input type="number" step="any" min="0" id="rped_proteinGiven" placeholder="' + translate('Amount in grams') + '" />'
    + '      </label>'
    + '      <br>'
    + '      <label for="rped_fatGiven">'
    + translate('Fat')
    + '          <input type="number" step="any" min="0" id="rped_fatGiven" placeholder="' + translate('Amount in grams') + '" />'
    + '      </label>'
    + '      <br>'
    + '      <label for="rped_insulinGiven">'
    + translate('Insulin Given')
    + '          <input type="number" step="0.05" min="0" id="rped_insulinGiven" placeholder="' + translate('Amount in units') + '"/>'
    + '      </label>'
    + '      <br>'
    + '      <label for="rped_duration">'
    + translate('Duration')
    + '          <input type="number" step="1" min="0" id="rped_duration" placeholder="' + translate('Duration in minutes') + '"/>'
    + '      </label>'
    + '      <br>'
    + '      <label for="rped_percent">'
    + translate('Percent')
    + '          <input type="number" step="10" id="rped_percent" placeholder="' + translate('Basal change in %') + '"/>'
    + '      </label>'
    + '      <br>'
    + '      <label for="rped_absolute">'
    + translate('Basal value')
    + '          <input type="number" step="0.05" id="rped_absolute" placeholder="' + translate('Absolute basal value') + '"/>'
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

treatments.report = function report_treatments(datastorage, sorteddaystoshow, options) {
  var Nightscout = window.Nightscout;
  var client = Nightscout.client;
  var translate = client.translate;
  var report_plugins = Nightscout.report_plugins;
  var profile = client.sbx.data.profile;

  // 'mmol', 'mmol/L' -> 'mmol'; anything else -> 'mg/dl'.
  function normalizeUnits (units) {
    return String(units || '').toLowerCase().includes('mmol') ? 'mmol' : 'mg/dl';
  }

  // A treatment's BG is in the units stored on the record (uploaders such as
  // AAPS may write mg/dl even when mmol is displayed); a record without units
  // is taken to be in the profile's units. Returns the BG in the report's units.
  function glucoseForDisplay (tr) {
    const glucose = Number(tr.glucose);
    if (!tr.glucose || isNaN(glucose)) { return tr.glucose; }
    const displayUnits = normalizeUnits(options.units);
    const glucoseUnits = normalizeUnits(tr.units || profile.getUnits());
    if (displayUnits === glucoseUnits) { return glucose; }
    return displayUnits === 'mmol'
      ? Math.round(glucose / consts.MMOL_TO_MGDL * 10) / 10
      : Math.round(glucose * consts.MMOL_TO_MGDL);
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

    pushIf(data.glucose, translate('Blood Glucose') + ': ' + glucoseForDisplay(data));
    pushIf(data.glucoseType, translate('Measurement Method') + ': ' + translate(data.glucoseType));

    pushIf(data.carbs, translate('Carbs Given') + ': ' + data.carbs);
    pushIf(data.protein, translate('Protein') + ': ' + data.protein);
    pushIf(data.fat, translate('Fat') + ': ' + data.fat);
    pushIf(data.insulin, translate('Insulin Given') + ': ' + data.insulin);
    pushIf(data.duration, translate('Duration') + ': ' + data.duration);
    pushIf(data.percent, translate('Percent') + ': ' + data.percent);
    pushIf(!isNaN(data.absolute), translate('Basal value') + ': ' + data.absolute);
    pushIf(data.preBolus, translate('Carb Time') + ': ' + data.preBolus + ' ' + translate('mins'));
    pushIf(data.notes, translate('Notes') + ': ' + data.notes);
    pushIf(data.enteredBy, translate('Entered By') + ': ' + data.enteredBy);

    var eventTime = data.eventTime || data.created_at;
    text.push(translate('Event Time') + ': ' + (eventTime ? profile.applyTimezone(moment(eventTime)).format('L LT') : profile.applyTimezone(moment()).format('L LT')));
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
      }).done(function treatmentDeleted (response) {
        console.info('treatment deleted', response);
      }).fail(function treatmentDeleteFail (response) {
        console.info('treatment delete failed', response);
        window.alert(translate('Deleting record failed') + '. ' + translate('Status') + ': ' + response.status);
      });
      delete datastorage[day];
      report_plugins.show();
    }
    maybePrevent(event);
    return false;
  }

  function editTreatment(event) {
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
            data.eventType = $('#rped_eventType').val();
            const glucoseInput = $('#rped_glucoseValue').val();
            // Untouched BG keeps its stored value and units; the field shows a converted, rounded value.
            const glucoseChanged = glucoseInput !== String(data.glucose ? glucoseForDisplay(data) : '');
            if (glucoseChanged) {
              data.glucose = glucoseInput;
            }
            data.glucoseType = $('#rp_edittreatmentdialog').find('input[name=rp_bginput]:checked').val();
            data.carbs = $('#rped_carbsGiven').val();
            data.protein = $('#rped_proteinGiven').val();
            data.fat = $('#rped_fatGiven').val();
            data.insulin = $('#rped_insulinGiven').val();
            data.duration = $('#rped_duration').val();
            data.percent = $('#rped_percent').val();
            data.absolute = $('#rped_absolute').val();
            data.profile = $('#rped_profile').val();
            data.notes = $('#rped_adnotes').val();
            data.enteredBy = $('#rped_enteredBy').val();
            data.eventTime = profile.parseInTimezone($('#rped_eventDateValue').val() + 'T' + $('#rped_eventTimeValue').val()).toISOString();
            // The input is in the report's units; an untouched BG keeps the record's own units.
            if (glucoseChanged || !data.glucose) {
              data.units = options.units;
            }
            treatmentTime.alignEditedRecord(data, data.eventTime);
            delete data.created_at;
            if (data.absolute === '') {
              delete data.absolute;
            }
            $( this ).dialog('close');
            saveTreatmentRecord(data);
            delete datastorage[day];
            report_plugins.show();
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
        $('#rped_eventType').val(data.eventType);
        $('#rped_glucoseValue').val(data.glucose ? glucoseForDisplay(data) : '').attr('placeholder', translate('Value in') + ' ' + options.units);
        $('#rped_bgfromsensor').prop('checked', data.glucoseType === 'Sensor');
        $('#rped_bgfrommeter').prop('checked', data.glucoseType === 'Finger');
        $('#rped_bgmanual').prop('checked', data.glucoseType === 'Manual');
        $('#rped_carbsGiven').val(data.carbs ? data.carbs : '');
        $('#rped_proteinGiven').val(data.protein ? data.protein : '');
        $('#rped_fatGiven').val(data.fat ? data.fat : '');
        $('#rped_insulinGiven').val(data.insulin ? data.insulin : '');
        $('#rped_duration').val(data.duration ? data.duration : '');
        $('#rped_percent').val(data.percent ? data.percent : '');
        $('#rped_absolute').val('absolute' in data ? data.absolute : '');
        $('#rped_profile').val(data.profile ? data.profile : '');
        $('#rped_adnotes').val(data.notes ? data.notes : '');
        $('#rped_enteredBy').val(data.enteredBy ? data.enteredBy : '');
        var eventTime = profile.applyTimezone(moment(data.created_at));
        $('#rped_eventTimeValue').val(eventTime.format('HH:mm'));
        $('#rped_eventDateValue').val(eventTime.format('YYYY-MM-DD'));
        $('#rped_eventType').focus();
      }

    });

    if (event) {
      event.preventDefault();
    }
    return false;
  }

  function saveTreatmentRecord(data) {
    if (!client.hashauth.isAuthenticated()) {
      window.alert(translate('Your device is not authenticated yet'));
      return false;
    }

    $.ajax({
      method: 'PUT'
    , url: '/api/v1/treatments/'
    , headers: client.headers()
    , data: data
    }).done(function treatmentSaved (response) {
      console.info('treatment saved', response);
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
      .append($('<th>').css('width','150px').attr('align','left').append(translate('Blood Glucose')))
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

    return $('<tr>').addClass('border_bottom')
      .append($('<td>')
        .append($('<img>').addClass('deleteTreatment').css('cursor','pointer').attr('title',translate('Delete record')).attr('src',icon_remove).attr('data',JSON.stringify(tr)).attr('day',day))
        .append('&nbsp;')
        .append($('<img>').addClass('editTreatment').css('cursor','pointer').attr('title',translate('Edit record')).attr('src',icon_edit).attr('data',JSON.stringify(tr)).attr('day',day))
      )
      .append($('<td>').text(profile.applyTimezone(moment(tr.created_at)).format(client.settings.timeFormat === 24 ? 'HH:mm' : 'h:mm A')))
      .append(eventCell)
      .append($('<td>').attr('align','center').text(toTextContent(tr.glucose
        ? glucoseForDisplay(tr) + (tr.glucoseType ? ' (' + translate(tr.glucoseType) + ')' : '')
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
      .append($('<td>').text(toTextContent(tr.notes ? tr.notes : '')));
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

  renderTable();
};
