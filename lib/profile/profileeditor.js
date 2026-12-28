'use strict';

// Phase 5b: pure profile-editor logic lives in lib/client-core/profile-editor/.
// This adapter still owns the jQuery/ajax/window glue but delegates record,
// profile, range, and migration operations to the pure modules below.
var coreProfileEditor = require('../client-core').profileEditor;
var coreRecords  = coreProfileEditor.records;
var coreProfiles = coreProfileEditor.profiles;
var coreRanges   = coreProfileEditor.ranges;
var coreMigrate  = coreProfileEditor.migrate;
var coreTime     = coreProfileEditor.timeUtils;
var typedNumber  = require('../client-core/typed-number');
var coreBuildDefaultProfile = coreProfileEditor.buildDefaultProfile;
var toTextContent = require('../utils/html').toTextContent;

var init = function init () {
  //for the tests window isn't the global object
  var $ = window.$;
  var Nightscout = window.Nightscout;
  var client = Nightscout.client;

  var c_profile = null;

  //some commonly used selectors
  var peStatus = $('.pe_status');
  var timezoneInput = $('#pe_timezone');
  var databaseRecords = $('#pe_databaserecords');
  var timeInput = $('#pe_time');
  var dateInput = $('#pe_date');
  // A failed fetch must not offer a fabricated profile for editing or saving.
  var profileControls = $('#pe_form').find('input, select, textarea, button');
  profileControls.prop('disabled', true);
  $('#pe_form').on('submit.profileLoad', function (event) {
    if (c_profile === null) event.preventDefault();
  });

  client.init(function loaded () {

  console.log("LOADING CLIENT INIT");
  if (c_profile !== null) {
      return; // already loaded so don't load again
  }

  var translate = client.translate;
  var cloneDeep = client.utils.cloneDeep;

  var defaultprofile = coreBuildDefaultProfile();

//  , 'startDate': new Date()
//  defaultprofile.startDate.setSeconds(0);
//  defaultprofile.startDate.setMilliseconds(0);

  var icon_add = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAABa0lEQVQ4T6WTzysEYRjHP+/Mrv2hHOTuqJRNOfgPSORHokg4OClHcnVzVygHF6WIcuHMnyCHVRyI3ZYxa23vzOzs7LzamaI0e5i89fTWt/f5vPV5n1cQsXLbHepvfLv5JaLORoZNwMbyFo5vYfsWB0c7xAasLa5T/vCg45Oj48P4gJWFVYxCA63L5PzkND5gfm4Jo+Chd5W5OrtsDYgS1pQ1OTuNUfTQO8tcX9xE+QugYnS/X81MzGP7MpTWkEFVZY1KxcVPV3h27zAtA+oCagIcDfWUCgEje31qfHwK06gHjaF5iXQcHCV5lHmqqgQCNEAI0IsavCVDwNBurxoeGwmaAkDDwvYsqtIh//6AJUoklP97s62BbJYeAqIcpJNZsoM+r2aVbKKOekiBL8An3BuAEiGg1SSKAYnttpFxPdR9Jv4zipxFTUuQKqsfYbFGWfTYuO06yRfxIyweoLuG+iMsFuBfvzFy7FqE33vs2BFqlfN5AAAAAElFTkSuQmCC';
  var icon_remove = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAACrElEQVQ4T42Ty2sTQRzHv5tmk2yyjRNtpfZhL8V6s2KoUNC2XqwgaCsVQcGiFqpHi0c9iRdR/ANE9KR40FIQX4cueKoPaKFoLdSYNtE0abKT1+5s9iW7aUMiHtzTzO7v85md+c6PA4DrHbsPCKIgOWO1pA7dT6YXnXH949SE/F63pqwZtRrO+SCKgjQ5NUV+azpmHj2krMwaJC4c8Erj+/eRyloMMwWFKgbn1nC3ervlK1evkXBLGBZT8SOewotnTylTNLdgeg/pDgZDC2cPHSR8bB22DVC9hFe0SG/H0xFXcHlykjRHRDBWgJcZSCY38Xx2lhqMnRYE34Px/sN9vlQWeoHBAx2yXsRruVAVuFsIBaSJ8+eJGPaBqQV4NROJjTzez89jLBoFn6FgybQL54wS3uTyVDFQ3cL2IYpBv3RhdJSIIQ80tQyv7gEqJvS8AmUlBs7UXPhtjtZgh3UFNYngk86NHCfNAg9dMwHVBPu+CpsVkTXKeJeVG+AGgTOZ3tt6MSKKjy+NjEBjFrR4ElZmA4pdxstMFsyyJu6tZZ7Ux9vwB6EAL50ZGiRECEPPUOixVTRxHlicgSVWxEdZpuZWfNuS2hk48NjwMIkIYZglBnV5Cbqtws/5IaAJmsfCglrEl2y2QeKmEBJ80tixKmxrFpSVr0gV0viQoxho2YUuPohmeFD22PiklLC4ma5JuBvdrfLJI0dJd0s7bM0ES8aR/BXDXGaTskqlL+D3Lwy0tZEePoAd4EA5YF4tYymdonfjmQh3s6dTPjU4SHYGwjAKecSXFyGlM1TdytntE56T+ts7SC/vhw3gm6njc2Kd3vm5Ub1IwQAvnYhGiZpYw1wiWYPrIw7wnBTt7CLOOwdmut14kQQvqt24tfK/utGR6LaF+iRqMf4N/O/8D28HiiCRYqzAAAAAAElFTkSuQmCC';
  //var icon_clone = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAACSklEQVQ4T5VTYU9SYRR+zn0vXhDEFyRBXcpmbZnZsOXsI2xpVnNcv/ilufET8h/oL8h/gN/aWhs2yjKt26rPSvUh5yQodQlqgKQCd5fbLg2jxlycT+/OOc85z/OcvYSa8MoRLqimUEuzOSgwBl0nFFUtW1K1J/Ho6Hxtr/H2yQqnarJ3fFHucNnC57tdXIUJhydl6CAwIhwfFXCwf5hUC6XpjYXAQgUcUngRzkxlgHc0Kl+57I443S7s5VQwxqCVCYVSGfkTFSQQmsQmHGVzKJ78nJMs2izBohRg8ZFB293iSPQPdPOiqiOdyiGdysdKmp4t64LXxlu9otUKTVdhkSSUjgooHOez7R1uvr2bA10cfx66cb0n3GS14tPHrWz6R34i+fT2m6q0rruv7tvs9gdOtxNk0mA2SRB0gqVZwGb8AOSbXIkMDV+Qt7cy2IinJ+LRWxWNf5ur+Kx2vub0OABRg2QSIYqEr/EMaHjqrdJ/tce/upqIxR76B/8FVzySFc7MzWvtnW6vyjSAAFFgyBkSrt17n7jU1+ldjcVn1x+PzNTZzkWLTXF5zvmYmaEslCEIxnUE7H07AA1NvVPaO9r8X5Kpic+Pfp+oNvpCH/R6rKo5GphUIq1Oh7y++T2wv/LHvLNAtTXqHX8Zkqyt4XQ6M73/emzuf4GnDLg/wu0tbYliqTifWhqZbniAAfCMLs/oRMHU0s26VzjTA6PI/QqXJC1BxAZ3XwSSjbA4/UyesWU/Y2Jw51mgIRmnA4ytXXcU385iINYIg1+OJdcoyf/hkgAAAABJRU5ErkJggg==';
  //var icon_apply = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAACh0lEQVQ4T5XSXUhTYRgH8P85O+fMOZ3H2WButc7MD3AQWyaYIRZEqANpt9HHCiwvIhWim8gPiqArJailVmdhJGEI3USk4rAQc1MnTdMitZhtfm86ncvcYhMls2i9l+/Hj//zvA+B/1kmcKSArGIohmNIZoIMkRVE1O95sOQaOXCCK+KUYgWcy99gne2zRA1Q9VR1/u7DVcVcIdyrLshFCtQPNyIqgG6gtWImduB69lVM+r9EQqvEajQM8dEBokcxnSWas0fSElMw5B1EdlIuLM43GJxz1P0zgfhhjDFDmsFf1pVixOeASqTGgt+Llk+tEwCt2wDuQgsSWghgxwXYNxvL8iwbIoLjN3KvsQQVRCAUgIyWg3c0wRdYPmoz2C0E7qE2NUFdnpa4D73TfZgLLNThIirCCGuW8MWpRcYC9TF8DYwhPU6DtvEO2Kb666zF9sidMBC6lVsJES1EiCDwZPQZHHMfzBJB7ONdcbLOm3mVcP9wQi5UwO2bQdP7pxOi9aDOYrB7NgATQnfyb2Mq4AJN0eDiU9A82oL+6UFcyS7DXqkSfixDKpDB1P8Ai98Xdd1661aZBO6jNif5YPm5zFOYXZsCQzHYE8dhZP4jspK1mAm6oYpR49Xn1+iZtNW81fdU/zp8kSaSDSSfpzxkPK85jfn1WawSK9BI9mMJXkiFSXAvzYAfMNu79O90v0/u1jdKzPER5IzmJLyhefiJFchFyWApKUzWRnj8Hp1F370VfRPaNgfKZgWfIlEZL2WVQsAASUIZ2sY60Ou01bQXdm2L/kcgvJn5PJ3nElTG0qwSuHwutAy32tsLunZE/ysQPsh5caCaoYRlQgHjoUnC8PK4ZUf0TeAnGJ/iJEGClrwAAAAASUVORK5CYII=';

  // The number typed, null for an empty field, or the text itself when it is not
  // clearly one number, so the field keeps showing it and the save can name it.
  function profileNumber (value) {
    var number = typedNumber(value);
    return isNaN(number) ? value : number;
  }

  // Why a record cannot be saved, or undefined: the first value that is empty
  // or is not clearly one number (the absorption rate may be empty).
  function clinicalValueProblem (record) {
    var problem;
    function check (name, label, value) {
      value = profileNumber(value);
      if (problem || typeof value === 'number') return;
      problem = value === null ? translate('Enter every profile value before saving.')
        : (name && name + ': ') + translate(label) + ': ' + translate('%1 is not a valid number', { params: [value] });
    }
    Object.keys(record.store).forEach(function eachProfile (name) {
      var profile = record.store[name];
      check(name, 'Duration of Insulin Activity (DIA)', profile.dia);
      // Unlike the others, a profile may be saved without an absorption rate.
      if (profileNumber(profile.carbs_hr) !== null) check(name, 'Carbs activity / absorption rate', profile.carbs_hr);
      [['I:C', 'carbratio'], ['ISF', 'sens'], ['Basal rate', 'basal'], ['Low', 'target_low'], ['High', 'target_high']].forEach(function eachField (field) {
        profile[field[1]].forEach(function eachEntry (entry) { check(name, field[0], entry.value); });
      });
    });
    return problem;
  }

  var mongorecords = [];
  var currentrecord = 0;
  var currentprofile = null;
  var dirty = false;

  // Fetch data from mongo
  peStatus.hide().text(translate('Loading profile records ...')).fadeIn('slow');
  $.ajax('/api/v1/profile.json?count=20', {
    headers: client.headers()
    , success: function (records) {
      client.profilefunctions.loadData(records); // do a conversion if needed
      mongorecords = client.profilefunctions.hasData() ? cloneDeep(client.profilefunctions.data) : [];
      // create new profile to be edited from last record
      if (mongorecords.length) {
        mongorecords.forEach(function eachMongoProfile (mongoprofile) {
          var migrationResult = coreMigrate.migrateRecordStore(mongoprofile, defaultprofile);
          migrationResult.mismatchedProfiles.forEach(function () {
            window.alert(translate('Time ranges of target_low and target_high don\'t  match. Values are restored to defaults.'));
          });
        });

        peStatus.hide().text(translate('Values loaded.')).fadeIn('slow');
      } else {
        mongorecords.push({
          defaultProfile: 'Default'
          , store : {
            'Default': cloneDeep(defaultprofile)
          }
          , startDate: new Date().toISOString()
        });
        peStatus.hide().text(translate('Default values used.')).fadeIn('slow');
      }
    }
    , error: function () {
      peStatus.hide().text(translate('Your profile could not be loaded. Reload before editing.')).fadeIn('slow');
    }
  }).done(initeditor);

  function initeditor() {
    // This callback runs only after a successful fetch, including an empty one.
    profileControls.prop('disabled', false);
    $('#pe_history').toggle(client.settings.extendedSettings.profile && client.settings.extendedSettings.profile.history);
    $('#pe_multiple').toggle(client.settings.extendedSettings.profile && client.settings.extendedSettings.profile.multiple);

    // Load timezones
    timezoneInput.empty();
    client.ctx.timezones.forEach(function addTz(tz) {
      timezoneInput.append('<option value="' + tz + '">' + tz + '</option>');
    });

    $('#pe_form').find('button').click(profileSubmit);

    $('#pe_profiles').unbind().bind('change', profileChange);
    $('#pe_profile_add').unbind().bind('click', profileAdd);
    $('#pe_profile_remove').unbind().bind('click', profileRemove);
    $('#pe_profile_clone').unbind().bind('click', profileClone);

    $('#pe_databaserecords').unbind().bind('change',recordChange);
    $('#pe_records_add').unbind().bind('click', recordAdd);
    $('#pe_records_remove').unbind().bind('click', recordRemove);
    $('#pe_records_clone').unbind().bind('click', recordClone);

    // Add handler for style switching
    $('#pe_perGIvalues').unbind().on('change', switchStyle);

    // display status
    $('#pe_units').text(client.settings.units);
    $('#pe_timeformat').text(client.settings.timeFormat+'h');
    $('#pe_title').text(client.settings.customTitle);

    currentprofile = mongorecords[currentrecord].defaultProfile;

    // prepare basal profiles
    initRecord();
    // hide unused style of ratios
    switchStyle();

    console.log('Done initeditor()');
  }

  function initRecord() {
    databaseRecords.empty();
    for (var r = 0; r < mongorecords.length; r++ ) {
      databaseRecords.append('<option value="' + r + '">' + translate('Valid from:') + ' ' + new Date(mongorecords[r].startDate).toLocaleString() + '</option>');
    }
    databaseRecords.val(currentrecord);

    timeInput.val(client.ctx.moment(mongorecords[currentrecord].startDate).format('HH:mm'));
    dateInput.val(client.ctx.moment(mongorecords[currentrecord].startDate).format('YYYY-MM-DD'));

    initProfile();
  }

  function timeDiffMinutes(time1, time2)
  {
    var minutes1 = toMinutesFromMidnight(time1);
    var minutes2 = toMinutesFromMidnight(time2);
    if (minutes2 <= minutes1) {
      minutes2 += 24*60;
    }
    return minutes2-minutes1;
  }
  function refreshTotalBasal()
  {
    GUIToObject();
    var total = 0;
    for (var i=0, len=c_profile['basal'].length; i<len; i++) {
      var time1 = c_profile['basal'][i].time;
      var time2 = c_profile['basal'][(i+1)%len].time;
      var value = c_profile['basal'][i].value;
      total += timeDiffMinutes(time1,time2) * (typeof value === 'number' ? value : NaN) / 60
    }
    $('#pe_basalTotal_placeholder').html(Math.round(total*1000)/1000);
  }

  function initProfile() {
    var record = mongorecords[currentrecord];
    // fill profilenames
    $('#pe_profiles').empty();

    for (var key in record.store) {
      if (Object.prototype.hasOwnProperty.call(record.store,key)) {
        $('#pe_profiles').append($('<option>').val(key).text(key === '' ? translate('(unnamed)') : toTextContent(key)));
      }
    }

    $('#pe_profiles').val(currentprofile);
    $('#pe_profile_name').val(currentprofile);

    const validSelection = typeof currentprofile === 'string'
      && Object.prototype.hasOwnProperty.call(record.store, currentprofile);
    $('#pe_form').find('button').prop('disabled', !validSelection);
    if (!validSelection) {
      c_profile = null;
      $('#pe_basal_placeholder, #pe_ic_placeholder, #pe_isf_placeholder, #pe_targetbg_placeholder').empty();
      $('#pe_dia, #pe_hr').val('');
      window.alert(translate('The selected profile is missing. Select a profile before saving.'));
      return;
    }
    c_profile = record.store[currentprofile];
    mongorecords[currentrecord].defaultProfile = currentprofile;
    // Set values from profile to html
    fillTimeRanges();
    refreshTotalBasal();
  }

  // Handling of record list box change
  function recordChange (event) {
    if (dirty && window.confirm(translate('Save current record before switching to new?'))) {
      profileSubmit();
    }
    currentrecord = databaseRecords.val();
    currentprofile = mongorecords[currentrecord].defaultProfile;
    initRecord();
    dirty = false;
    maybePreventDefault(event);
  }

  function recordAdd (event) {
    if (dirty && window.confirm(translate('Save current record before switching to new?'))) {
      profileSubmit();
    }
    var res = coreRecords.addRecord(mongorecords, defaultprofile);
    currentrecord = res.currentIndex;
    currentprofile = res.currentProfile;
    initRecord();
    dirty = true;
    maybePreventDefault(event);
  }

  function recordRemove (event) {
    if (mongorecords.length > 1 && window.confirm(translate('Delete record')+'?')) {
      if (mongorecords[currentrecord]._id) {
        $.ajax({
          method: 'DELETE'
          , url: '/api/v1/profile/'+mongorecords[currentrecord]._id
          , headers: client.headers()
        }).done(function postSuccess () {
          console.info('profile deleted');
          peStatus.hide().text(status).fadeIn('slow');
          var res = coreRecords.removeRecord(mongorecords, currentrecord);
          currentrecord = res.currentIndex;
          currentprofile = res.currentProfile;
          initRecord();
          dirty = false;
        }).fail(function(xhr, status, errorThrown)  {
          console.error('Profile not removed', status, errorThrown);
          peStatus.hide().text(status).fadeIn('slow');
        });
      } else {
        var res = coreRecords.removeRecord(mongorecords, currentrecord);
        currentrecord = res.currentIndex;
        currentprofile = res.currentProfile;
        initRecord();
        dirty = false;
      }
    }
    maybePreventDefault(event);
    return false;
  }

  function recordClone (event) {
    if (dirty && window.confirm(translate('Save current record before switching to new?'))) {
      profileSubmit();
    }
    GUIToObject();
    var res = coreRecords.cloneRecord(mongorecords, currentrecord);
    currentrecord = res.currentIndex;
    currentprofile = res.currentProfile;
    initRecord();
    dirty = true;

    maybePreventDefault(event);
  }

  // Handling of profile list box change
  function profileChange (event) {
    var record = mongorecords[currentrecord];
    var newpr = $('#pe_profiles').val();
    if (!c_profile) {
      currentprofile = newpr;
      initProfile();
      maybePreventDefault(event);
      return false;
    }
    // copy values from html to c_profile
    GUIToObject();

    var newname = $('#pe_profile_name').val();
    // Preserve existing unnamed profiles; do not create new blank names.
    if (!newname.trim()) newname = currentprofile;
    if (newname !== '' && !isNaN(newname)) newname = 'Profile' + newname;

    if (currentprofile !== newname) {
      // rename if already exists
      while (Object.prototype.hasOwnProperty.call(record.store, newname)) {
        newname += '1';
      }
      record.store[newname] = record.store[currentprofile];
      delete record.store[currentprofile];
      dirty = true;
    }
    if (newpr === currentprofile) { // fake call to update values
      newpr = newname;
    }
    currentprofile = newpr;
    initProfile();

    maybePreventDefault(event);
    return false;
  }

  function profileAdd (event) {
    var record = mongorecords[currentrecord];
    var res = coreProfiles.addProfile(record, defaultprofile);
    currentprofile = res.currentProfile;
    dirty = true;

    initProfile();
    maybePreventDefault(event);
    return false;
  }

  function profileRemove (event) {
    var record = mongorecords[currentrecord];
    var res = coreProfiles.removeProfile(record, currentprofile);
    if (res.removed) {
      currentprofile = res.currentProfile;
      initProfile();
      dirty = true;
    }

    maybePreventDefault(event);
    return false;
  }

  function profileClone (event) {
    GUIToObject();
    var record = mongorecords[currentrecord];
    var base = $('#pe_profile_name').val();
    var res = coreProfiles.cloneProfile(record, currentprofile, base);
    currentprofile = res.currentProfile;
    dirty = true;

    initProfile();
    maybePreventDefault(event);
    return false;
  }

  // Handling html events and setting/getting values
  function switchStyle(event) {
    if (!$('#pe_perGIvalues').is(':checked')) {
      $('#pe_simple').show('slow');
      $('#pe_advanced').hide('slow');
    } else {
      $('#pe_simple').hide('slow');
      $('#pe_advanced').show('slow');
    }
    maybePreventDefault(event);
  }

  // An add or a change that leaves a row without a start is not made: the row would
  // be saved without its time.
  var noStartLeft = 'This change was not made: a row would have no start time left before midnight.';

  function hasRoom(rows) {
    return coreRanges.layoutStarts(cloneDeep(rows)).fits;
  }

  function canAddRow(rows, pos) {
    var fits = hasRoom(coreRanges.addRangeStop(cloneDeep(rows), pos));
    if (!fits) window.alert(translate(noStartLeft));
    return fits;
  }

  function fillTimeRanges(event) {
    if (event) {
      var previous = cloneDeep(c_profile);
      GUIToObject();
      ['basal', 'carbratio', 'sens', 'target_low'].forEach(function (array) {
        if (hasRoom(c_profile[array]) || !hasRoom(previous[array])) return;
        c_profile[array].forEach(function (row, i) { row.time = previous[array][i].time; });
        window.alert(translate(noStartLeft));
      });
    }

    function startSelect(id, starts) {
      var select = $('<select>').attr('class','pe_selectabletime').attr('id',id);
      starts.forEach(function (start) {
        select.append('<option value="' + toTimeString(start) + '">' + toDisplayTime(start) + '</option>');
      });
      return select;
    }

    function addSingleLine(e,i,starts) {
      var tr = $('<tr>');
      var select = startSelect(e.prefix+'_from_'+i, starts);

      tr.append($('<td>').append(translate('From') + ': ').append(select));
      tr.append($('<td>').append(e.label).append($('<input type="text">').attr('id',e.prefix+'_val_'+i).attr('value',c_profile[e.array][i].value).attr('class', e.prefix + '_value')));
      var icons_td = $('<td>').append($('<img>').attr('class','addsingle').attr('style','cursor:pointer').attr('title',translate('Add new interval before')).attr('src',icon_add).attr('array',e.array).attr('pos',i));
      if (c_profile[e.array].length>1) {
        icons_td.append($('<img>').attr('class','delsingle').attr('style','cursor:pointer').attr('title',translate('Delete interval')).attr('src',icon_remove).attr('array',e.array).attr('pos',i));
      }
      tr.append(icons_td);

      return tr[0].outerHTML;
    }    // Fill dropdown boxes
    [{prefix:'pe_basal', array:'basal', label: translate('Basal rate') + ' : '},
     {prefix:'pe_ic', array:'carbratio', label: translate('I:C') + ' : '},
     {prefix:'pe_isf', array:'sens', label: translate('ISF') + ' : '}
    ].forEach(function (e) {
      var html = '<table>';
      var starts = coreRanges.layoutStarts(c_profile[e.array]).starts;
      for (var i=0; i<c_profile[e.array].length; i++) {
        html += addSingleLine(e,i,starts[i]);
      }
      html += '<tr><td></td><td></td><td><img class="addsingle" style="cursor:pointer" title="' + translate('Add new interval before') + '" src="'+icon_add+'" array="'+e.array+'" pos="'+i+'" href="#"></td></tr>';
      html += '</table>';
      $('#'+e.prefix+'_placeholder').html(html);
    });
    $('.pe_basal_value').on('change keyup paste', refreshTotalBasal);
    $('.addsingle').click(function addsingle_click() {
      var array = $(this).attr('array');
      var pos = $(this).attr('pos');
      GUIToObject();
      if (!canAddRow(c_profile[array], pos)) return false;
      coreRanges.addRangeStop(c_profile[array], pos);
      var retVal = fillTimeRanges();
      refreshTotalBasal();
      return retVal;
    });

    $('.delsingle').click(function delsingle_click() {
      var array = $(this).attr('array');
      var pos = $(this).attr('pos');
      GUIToObject();
      coreRanges.removeRangeStop(c_profile[array], pos);
      var retVal = fillTimeRanges();
      refreshTotalBasal();
      return retVal;
    });

    function addBGLine(i,starts) {
      var tr = $('<tr>');
      var select = startSelect('pe_targetbg_from_'+i, starts);
      tr.append($('<td>').append(translate('From') + ': ').append(select));
      tr.append($('<td>').append(translate('Low') + ' : ').append($('<input type="text">').attr('id','pe_targetbg_low_'+i).attr('value',c_profile.target_low[i].value)));
      tr.append($('<td>').append(translate('High') + ' : ').append($('<input type="text">').attr('id','pe_targetbg_high_'+i).attr('value',c_profile.target_high[i].value)));
      var icons_td = $('<td>').append($('<img>').attr('class','addtargetbg').attr('style','cursor:pointer').attr('title',translate('Add new interval before')).attr('src',icon_add).attr('pos',i));
      if (c_profile.target_low.length>1) {
        icons_td.append($('<img>').attr('class','deltargetbg').attr('style','cursor:pointer').attr('title',translate('Delete interval')).attr('src',icon_remove).attr('pos',i));
      }
      tr.append(icons_td);
      return tr[0].outerHTML;
    }


    // target BG
    var html = '<table>';
    var targetStarts = coreRanges.layoutStarts(c_profile.target_low).starts;
    for (var i=0; i<c_profile.target_low.length; i++) {
      html += addBGLine(i,targetStarts[i]);
    }
    html += '<tr><td></td><td></td><td></td><td><img class="addtargetbg" style="cursor:pointer" title="' + translate('Add new interval before') + '" src="'+icon_add+'" pos="'+i+'" href="#"></td></tr>';
    html += '</table>';
    $('#pe_targetbg_placeholder').html(html);

    $('.addtargetbg').click(function addtargetbg_click() {
      var pos = $(this).attr('pos');
      GUIToObject();
      if (!canAddRow(c_profile.target_low, pos)) return false;
      coreRanges.addTargetStop(c_profile.target_low, c_profile.target_high, pos);
      dirty = true;
      return fillTimeRanges();
    });

    $('.deltargetbg').click(function deltargetbg_click() {
      var pos = $(this).attr('pos');
      GUIToObject();
      coreRanges.removeTargetStop(c_profile.target_low, c_profile.target_high, pos);
      dirty = true;
      return fillTimeRanges();
    });

    $('.pe_selectabletime').unbind().on('change', fillTimeRanges).on('change', refreshTotalBasal);

    objectToGUI();
    maybePreventDefault(event);
    return false;
  }

  // fill GUI with values from c_profile object
  function objectToGUI() {

    $('#pe_dia').val(c_profile.dia);
    $('#pe_hr').val(c_profile.carbs_hr);
    $('#pe_perGIvalues').prop('checked', c_profile.perGIvalues);
    $('#pe_hr_high').val(c_profile.carbs_hr_high);
    $('#pe_hr_medium').val(c_profile.carbs_hr_medium);
    $('#pe_hr_low').val(c_profile.carbs_hr_low);
    $('#pe_delay_high').val(c_profile.delay_high);
    $('#pe_delay_medium').val(c_profile.delay_medium);
    $('#pe_delay_low').val(c_profile.delay_low);

    // find the right zone regardless of string case

    var foundCase = c_profile.timezone;

    if (foundCase != "") {
      var lcZone = c_profile.timezone.toLowerCase();

      client.ctx.timezones.forEach(function testCase(tz) {
        if (tz.toLowerCase() == lcZone) foundCase = tz;
      });
    }

    timezoneInput.val(foundCase);

    var index;
    [ { prefix:'pe_basal', array:'basal' },
      { prefix:'pe_ic',    array:'carbratio' },
      { prefix:'pe_isf',   array:'sens' }
    ].forEach(function (e) {
      for (index=0; index<c_profile[e.array].length; index++) {
        $('#'+e.prefix+'_from_'+index).val(c_profile[e.array][index].time);
        $('#'+e.prefix+'_val_'+index).val(c_profile[e.array][index].value);
      }
    });

    for (index=0; index<c_profile.target_low.length; index++) {
      $('#pe_targetbg_from_'+index).val(c_profile.target_low[index].time);
      $('#pe_targetbg_low_'+index).val(c_profile.target_low[index].value);
      $('#pe_targetbg_high_'+index).val(c_profile.target_high[index].value);
    }
    //console.info(JSON.stringify(c_profile));
  }

  // Grab values from html GUI to object
  function GUIToObject() {
    if (!c_profile) return;
    var oldProfile = cloneDeep(c_profile);

    c_profile.units = client.settings.units;

    c_profile.dia = profileNumber($('#pe_dia').val());
    c_profile.carbs_hr = profileNumber($('#pe_hr').val());
    c_profile.delay = 20;
    c_profile.perGIvalues = $('#pe_perGIvalues').is(':checked');
    c_profile.carbs_hr_high = parseInt($('#pe_hr_high').val());
    c_profile.carbs_hr_medium = parseInt($('#pe_hr_medium').val());
    c_profile.carbs_hr_low = parseInt($('#pe_hr_low').val());
    c_profile.delay_high = parseInt($('#pe_delay_high').val());
    c_profile.delay_medium = parseInt($('#pe_delay_medium').val());
    c_profile.delay_low = parseInt($('#pe_delay_low').val());

    // If the zone in the profile matches the editor profile
    // but case is different, preserve case

    var zone = timezoneInput.val();

    if (c_profile.timezone.toLowerCase() == timezoneInput.val().toLowerCase()) zone = c_profile.timezone;

    c_profile.timezone = zone;

    var index;
    [ { prefix:'pe_basal', array:'basal' },
      { prefix:'pe_ic',    array:'carbratio' },
      { prefix:'pe_isf',   array:'sens' }
    ].forEach(function (e) {
      for (index=0; index<c_profile[e.array].length; index++) {
        c_profile[e.array][index].time = $('#'+e.prefix+'_from_'+index).val();
        c_profile[e.array][index].value = profileNumber($('#'+e.prefix+'_val_'+index).val());
      }
    });

    for (index=0; index<c_profile.target_low.length; index++) {
      var input = $('#pe_targetbg_from_' + index);
      c_profile.target_low[index].time = input.val();
      c_profile.target_low[index].value = profileNumber($('#pe_targetbg_low_'+index).val());
      c_profile.target_high[index].time = input.val();
      c_profile.target_high[index].value = profileNumber($('#pe_targetbg_high_'+index).val());
    }
    if (JSON.stringify(oldProfile) !== JSON.stringify(c_profile)) {
      dirty = true;
    }
  }
  /**
   * @param {string} time
   * @returns {number}
   */
  function toMinutesFromMidnight(time) {
    return coreTime.toMinutesFromMidnight(time);
  }

  function toTimeString(minfrommidnight) {
    return coreTime.toTimeString(minfrommidnight);
  }

  function toDisplayTime (minfrommidnight) {
    var time = client.ctx.moment.utc().startOf('day').add(minfrommidnight,'minutes'); // using utc to avoid daylight saving offset
    return client.settings.timeFormat === 24 ? time.format('HH:mm') : time.format('h:mm A');
  }

  function profileSubmit(event) {
    if (!c_profile) {
      maybePreventDefault(event);
      return false;
    }
    if (!client.hashauth.isAuthenticated()) {
      window.alert(translate('Your device is not authenticated yet'));
      return false;
    }

    profileChange(event);
    var record = mongorecords[currentrecord];
    var problem = clinicalValueProblem(record);
    if (problem) {
      window.alert(problem);
      return false;
    }
    record.startDate = new Date(client.utils.mergeInputTime(timeInput.val(), dateInput.val())).toISOString( );
    record.created_at = new Date().toISOString( );
    record.srvModified = new Date().getTime(); // remove when switching to v3 API

    var adjustedRecord = cloneDeep(record);

    for (var key in adjustedRecord.store) {
      if (Object.prototype.hasOwnProperty.call(adjustedRecord.store,key)) {
        var profile = adjustedRecord.store[key];
        if (!profile?.perGIvalues) {
          delete profile.perGIvalues;
          delete profile.carbs_hr_high;
          delete profile.carbs_hr_medium;
          delete profile.carbs_hr_low;
          delete profile.delay_high;
          delete profile.delay_medium;
          delete profile.delay_low;
        }
      }
    }
    adjustedRecord.defaultProfile = currentprofile;
    adjustedRecord.units = client.settings.units;

    delete record.convertedOnTheFly;
    delete adjustedRecord.convertedOnTheFly;

    console.info('saving profile');
    peStatus.hide().text(translate('Saving profile')).fadeIn('slow');

    // Hide the form until the ajax PUT is done.
    // This is a crude way of preventing the user from changing the inputs whilst waiting.
    // If the user was able to make changes, they'd be lost when the done callback redraws anyway.
    $('#pe_form').hide();
    var headers = client.headers();
    headers['Content-Type'] = 'application/json';
    $.ajax({
      method: 'PUT'
      , url: '/api/v1/profile/'
      , data: JSON.stringify(adjustedRecord)
      , headers: headers
    }).done(function postSuccess (data, status) {
      console.info('profile saved', data);
      $('#pe_form').show(); // allow edits again
      peStatus.hide().text(status).fadeIn('slow');
      record._id = data._id;
      initRecord();
      dirty = false;
    }).fail(function(xhr, status, errorThrown)  {
      console.error('Profile not saved', status, errorThrown);
      $('#pe_form').show(); // allow edits again
      var message = xhr.responseJSON?.message; // names the entry the server refused
      peStatus.hide().text(typeof message === 'string' && message ? message : status).fadeIn('slow');
    });
    return false;
  }

  function maybePreventDefault (event) {
    if (event) {
      event.preventDefault();
    }
  }
  });
};

module.exports = init;
