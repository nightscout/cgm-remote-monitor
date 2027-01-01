var htmlUtils = require('../utils/html');
var displaySettings = require('../display-settings');
var typedNumber = require('../client-core/typed-number');
var refuseUnclearNumber = require('../client/unclear-number');

var init = function init () {
  'use strict';
  //for the tests window isn't the global object
  var $ = window.$;
  var Nightscout = window.Nightscout;
  var client = Nightscout.client;
  var report_plugins_preinit = Nightscout.report_plugins_preinit;
  var report_plugins;
  var guiReady = false;

  // Every socket connect authorizes and runs this callback, so page setup is
  // done on the first one and reconnects leave the GUI state as the user
  // left it.
  client.init(function loaded () {
    if (guiReady) { return; }
    guiReady = true;

    var moment = client.ctx.moment;

    report_plugins = report_plugins_preinit(client.ctx);
    Nightscout.report_plugins = report_plugins;

    // init HTML code
    report_plugins.addHtmlFromPlugins(client);
    // make show() accessible outside for treatments.js
    report_plugins.show = show;

    var translate = client.translate;

    var maxInsulinValue = 0
      , maxCarbsValue = 0
      , maxDailyCarbsValue = 0;
    var maxdays = 6 * 31;
    var datastorage = {};
    var daystoshow = {};
    var sorteddaystoshow = [];
    // Tracks which report tabs have already been drawn for the currently loaded
    // data, and the options used, so switching tabs can lazily render from the
    // already-loaded data instead of forcing a reload. Reset whenever the data
    // is reloaded (i.e. when the time range changes and the report is re-run).
    var renderedPlugins = {};
    var lastShownOptions = null;

    var targetBGdefault = {
      'mg/dl': {
        low: client.settings.thresholds.bgTargetBottom
        , high: client.settings.thresholds.bgTargetTop
      }
      , 'mmol': {
        low: client.utils.scaleMgdl(client.settings.thresholds.bgTargetBottom)
        , high: client.utils.scaleMgdl(client.settings.thresholds.bgTargetTop)
      }
    };

    var uniqSgv = require('./uniqsgv');

    prepareGUI();
    if (displaySettings.isResponsive(client.settings)) {
      require('./modern-report-layout')($);
    }

    // Load the initial week once the client has a usable profile snapshot.
    // User edits or a manual Show take priority over this deferred first load.
    var initialReportPending = true;
    var initialReportTimer;
    var initialReportAttempts = 0;
    var initialFrom = $('#rp_from').val(), initialTo = $('#rp_to').val();
    $('#report-filters').on('input.initialReport change.initialReport', ':input', cancelInitialReport);
    $('.presetdates').on('click.initialReport', cancelInitialReport);

    function cancelInitialReport () {
      initialReportPending = false;
      window.clearTimeout(initialReportTimer);
      $('#report-filters').off('.initialReport');
      $('.presetdates').off('.initialReport');
    }

    function loadInitialReport () {
      if (!initialReportPending) return;
      if ($('#rp_from').val() !== initialFrom || $('#rp_to').val() !== initialTo) {
        cancelInitialReport();
        return;
      }
      var profile = client.sbx && client.sbx.data && client.sbx.data.profile;
      var ready = profile && typeof profile.parseInTimezone === 'function' && typeof profile.applyTimezone === 'function' &&
        (profile.data || !client.profilefunctions || (client.dataLastUpdated && !client.profilefunctions.data));
      if (ready) {
        var today = profile.applyTimezone(moment());
        $('#rp_to').val(today.format('YYYY-MM-DD'));
        $('#rp_from').val(today.clone().subtract(6, 'days').format('YYYY-MM-DD'));
        $('#rp_enabledate').prop('checked', true);
        show();
      } else if (++initialReportAttempts < 120) {
        initialReportTimer = window.setTimeout(loadInitialReport, 250);
      } else {
        cancelInitialReport();
      }
    }

    // ****** FOOD CODE START ******
    var food_categories = Object.create(null);
    var food_list = [];

    var filter = {
      category: ''
      , subcategory: ''
      , name: ''
    };

    function fillFoodForm (event) {
      $('#rp_category').empty().append($('<option>').val('').text(translate('(none)')));
      Object.keys(food_categories).forEach(function eachCategory (s) {
        $('#rp_category').append($('<option>').val(s).text(htmlUtils.toTextContent(s)));
      });
      filter.category = '';
      fillFoodSubcategories();

      $('#rp_category').change(fillFoodSubcategories);
      $('#rp_subcategory').change(doFoodFilter);
      $('#rp_name').on('input', doFoodFilter);

      return maybePrevent(event);
    }

    function fillFoodSubcategories (event) {
      filter.category = $('#rp_category').val();
      filter.subcategory = '';
      $('#rp_subcategory').empty().append($('<option>').val('').text(translate('(none)')));
      if (filter.category !== '') {
        Object.keys(food_categories[filter.category] || {}).forEach(function eachSubCategory (s) {
          $('#rp_subcategory').append($('<option>').val(s).text(htmlUtils.toTextContent(s)));
        });
      }
      doFoodFilter();
      return maybePrevent(event);
    }

    function doFoodFilter (event) {
      if (event) {
        filter.category = $('#rp_category').val();
        filter.subcategory = $('#rp_subcategory').val();
        filter.name = $('#rp_name').val();
      }
      $('#rp_food').empty();
      for (var i = 0; i < food_list.length; i++) {
        if (filter.category !== '' && food_list[i].category !== filter.category) { continue; }
        if (filter.subcategory !== '' && food_list[i].subcategory !== filter.subcategory) { continue; }
        if (filter.name !== '' && food_list[i].name.toLowerCase().indexOf(filter.name.toLowerCase()) < 0) { continue; }
        var o = '';
        o += food_list[i].name + ' | ';
        o += translate('Portion') + ': ' + food_list[i].portion + ' ';
        o += food_list[i].unit + ' | ';
        o += translate('Carbs') + ': ' + food_list[i].carbs + ' g';
        $('#rp_food').append($('<option>').val(food_list[i]._id).text(htmlUtils.toTextContent(o)));
      }

      return maybePrevent(event);
    }

    $('#info').html('<b>' + translate('Loading food database') + ' ...</b>');
    $.ajax('/api/v1/food/regular.json', {
      headers: client.headers()
      , success: function foodLoadSuccess (records) {
        records.forEach(function(r) {
          food_list.push(r);
          if (r.category && !Object.prototype.hasOwnProperty.call(food_categories, r.category)) {
            food_categories[r.category] = Object.create(null);
          }
          if (r.category && r.subcategory) { food_categories[r.category][r.subcategory] = true; }
        });
        fillFoodForm();
      }
    }).done(function() {
      if (food_list.length) {
        enableFoodGUI();
      } else {
        disableFoodGUI();
      }
    }).fail(function() {
      disableFoodGUI();
    }).always(loadInitialReport);

    function enableFoodGUI () {
      $('#info').html('');

      $('.rp_foodgui').css('display', '');
      $('#rp_food').change(function(event) {
        $('#rp_enablefood').prop('checked', true);
        return maybePrevent(event);
      });
    }

    function disableFoodGUI () {
      $('#info').html('');
      $('.rp_foodgui').css('display', 'none');
    }

    // ****** FOOD CODE END ******

    function prepareGUI () {
      $('.presetdates').click(function(event) {
        var days = $(this).attr('days');
        $('#rp_enabledate').prop('checked', true);
        return setDataRange(event, days, this.dataset);
      });
      $('#rp_show').click(show);
      $('#rp_notes').bind('input', function(event) {
        $('#rp_enablenotes').prop('checked', true);
        return maybePrevent(event);
      });
      $('#rp_eventtype').bind('input', function(event) {
        $('#rp_enableeventtype').prop('checked', true);
        return maybePrevent(event);
      });
       // fill careportal events
      $('#rp_eventtype').empty();
      client.careportal.events?.forEach(function eachEvent (event) {
        $('#rp_eventtype').append('<option value="' + event.val + '">' + translate(event.name) + '</option>');
      });
      $('#rp_eventtype').append('<option value="sensor">' + '>>> ' + translate('All sensor events') + '</option>');

      $('#rp_exclude').empty().append($('#rp_eventtype option').clone()).on('change', function enableExclusion () {
        $('#rp_enableexclude').prop('checked', true);
      });

      $('#rp_targetlow').val(targetBGdefault[client.settings.units.toLowerCase()].low);
      $('#rp_targethigh').val(targetBGdefault[client.settings.units.toLowerCase()].high);

      if (client.settings.scaleY === 'linear') {
        $('#rp_linear').prop('checked', true);
        $('#wrp_linear').prop('checked', true);
      } else {
        $('#rp_log').prop('checked', true);
        $('#wrp_log').prop('checked', true);
      }

      $('.menutab').click(switchreport_handler);

      setDataRange(null, 7);
    }

    // The dashboard's colour function (lib/display-settings.js) against the
    // report's own target range: in range, or outside it. Reports always colour
    // readings (an analysis view, not a glance display), in the chosen palette,
    // with the shades for the light report canvas.
    function sgvToColor (sgv, options) {
      var target = { bgLow: options.targetLow, bgTargetBottom: options.targetLow, bgTargetTop: options.targetHigh, bgHigh: options.targetHigh };
      return displaySettings.sgvToColor(sgv, target, { theme: 'immersive', palette: displaySettings.resolve(client.settings).palette }, 'light');
    }

    function show (event) {
      cancelInitialReport();
      if (refuseUnclearNumber($, $('#rp_targetlow').parent(), translate)) return;
      // Populate the current selection once, before starting any reads.
      var options = { units: client.settings.units };

      // default time range if no time range specified in GUI
      var profile = client.sbx.data.profile;
      var timerange = '&find[created_at][$gte]=' + profile.parseInTimezone('2000-01-01').toISOString();
      //console.log(timerange, profile.getTimezone());
      options.targetLow = typedNumber($('#rp_targetlow').val()) ?? NaN;
      options.targetHigh = typedNumber($('#rp_targethigh').val()) ?? NaN;
      options.raw = $('#rp_optionsraw').is(':checked');
      options.iob = $('#rp_optionsiob').is(':checked');
      options.cob = $('#rp_optionscob').is(':checked');
      options.openAps = $('#rp_optionsopenaps').is(':checked');
      options.predicted = $('#rp_optionspredicted').is(':checked');
      options.predictedTruncate = $('#rp_optionsPredictedTruncate').is(':checked');
      options.basal = $('#rp_optionsbasal').is(':checked');
      options.profileTargets = $('#rp_profileTargets').is(':checked');
      options.notes = $('#rp_optionsnotes').is(':checked');
      options.food = $('#rp_optionsfood').is(':checked');
      options.insulin = $('#rp_optionsinsulin').is(':checked');
      options.insulindistribution = $('#rp_optionsdistribution').is(':checked');
      options.carbs = $('#rp_optionscarbs').is(':checked');
      options.scale = ($('#rp_linear').is(':checked') ? report_plugins.consts.SCALE_LINEAR : report_plugins.consts.SCALE_LOG);
      options.weekscale = ($('#wrp_linear').is(':checked') ? report_plugins.consts.SCALE_LINEAR : report_plugins.consts.SCALE_LOG);
      options.order = ($('#rp_oldestontop').is(':checked') ? report_plugins.consts.ORDER_OLDESTONTOP : report_plugins.consts.ORDER_NEWESTONTOP);
      options.width = parseInt($('#rp_size :selected').attr('x'));
      options.weekwidth = parseInt($('#wrp_size :selected').attr('x'));
      options.height = parseInt($('#rp_size :selected').attr('y'));
      options.weekheight = parseInt($('#wrp_size :selected').attr('y'));
      options.loopalyzer = $("#loopalyzer").hasClass("selected"); // We only want to run through Loopalyzer if that tab is selected
      if (options.loopalyzer) {
        options.iob = true;
        options.cob = true;
        options.openAps = true;
      }
      options.bgcheck = $('#rp_optionsbgcheck').is(':checked');
      options.othertreatments = $('#rp_optionsothertreatments').is(':checked');

      const reportStorage = require('./reportstorage');
      reportStorage.saveProps(options);
      var matchesneeded = 0;
      var exclusionRange = timerange;

      // date range
      function datefilter () {
        if ($('#rp_enabledate').is(':checked')) {
          matchesneeded++;
          var from = profile.parseInTimezone($('#rp_from').val());
          var to = profile.parseInTimezone($('#rp_to').val()).endOf('day');
          var rangeStart = '&find[created_at][$gte]=' + from.toISOString() + '&find[created_at][$lt]=';
          timerange = rangeStart + to.toISOString();
          exclusionRange = rangeStart + to.clone().add(1, 'ms').toISOString();

          //console.log($('#rp_from').val(), $('#rp_to').val(), profile.getTimezone(), timerange);
          while (from <= to) {
            if (daystoshow[from.format('YYYY-MM-DD')]) {
              daystoshow[from.format('YYYY-MM-DD')]++;
            } else {
              daystoshow[from.format('YYYY-MM-DD')] = 1;
            }
            from.add(1, 'days');
          }
        }
        //console.log('Dayfilter: ',daystoshow);
        foodfilter();
      }

      //food filter
      function foodfilter () {
        if ($('#rp_enablefood').is(':checked')) {
          matchesneeded++;
          var _id = $('#rp_food').val();
          if (_id) {
            var treatmentData;
            var tquery = '?find[boluscalc.foods._id]=' + _id + timerange;
            $.ajax('/api/v1/treatments.json' + tquery, {
              headers: client.headers()
              , success: function(xhr) {
                treatmentData = xhr.map(function(treatment) {
                  return profile.applyTimezone(moment(treatment.created_at)).format('YYYY-MM-DD');
                });
                // unique it
                treatmentData = $.grep(treatmentData, function(v, k) {
                  return $.inArray(v, treatmentData) === k;
                });
                treatmentData.sort(function(a, b) { return a > b; });
              }
            }).done(function() {
              //console.log('Foodfilter: ',treatmentData);
              for (var d = 0; d < treatmentData.length; d++) {
                if (daystoshow[treatmentData[d]]) {
                  daystoshow[treatmentData[d]]++;
                } else {
                  daystoshow[treatmentData[d]] = 1;
                }
              }
              notesfilter();
            });
          }
        } else {
          notesfilter();
        }
      }

      //notes filter
      function notesfilter () {
        if ($('#rp_enablenotes').is(':checked')) {
          matchesneeded++;
          var notes = $('#rp_notes').val();
          if (notes) {
            var treatmentData;
            var tquery = '?find[notes]=/' + notes + '/i';
            $.ajax('/api/v1/treatments.json' + tquery + timerange, {
              headers: client.headers()
              , success: function(xhr) {
                treatmentData = xhr.map(function(treatment) {
                  return profile.applyTimezone(moment(treatment.created_at)).format('YYYY-MM-DD');
                });
                // unique it
                treatmentData = $.grep(treatmentData, function(v, k) {
                  return $.inArray(v, treatmentData) === k;
                });
                treatmentData.sort(function(a, b) { return a > b; });
              }
            }).done(function() {
              //console.log('Notesfilter: ',treatmentData);
              for (var d = 0; d < treatmentData.length; d++) {
                if (daystoshow[treatmentData[d]]) {
                  daystoshow[treatmentData[d]]++;
                } else {
                  daystoshow[treatmentData[d]] = 1;
                }
              }
              eventtypefilter();
            });
          }
        } else {
          eventtypefilter();
        }
      }

      //event type filter
      function eventtypefilter () {
        if ($('#rp_enableeventtype').is(':checked')) {
          matchesneeded++;
          var eventtype = $('#rp_eventtype').val();
          if (eventtype) {
            var treatmentData;
            var tquery = '?find[eventType]=/' + eventtype + '/i';
            $.ajax('/api/v1/treatments.json' + tquery + timerange, {
              headers: client.headers()
              , success: function(xhr) {
                treatmentData = xhr.map(function(treatment) {
                  return profile.applyTimezone(moment(treatment.created_at)).format('YYYY-MM-DD');
                });
                // unique it
                treatmentData = $.grep(treatmentData, function(v, k) {
                  return $.inArray(v, treatmentData) === k;
                });
                treatmentData.sort(function(a, b) { return a > b; });
              }
            }).done(function() {
              //console.log('Eventtypefilter: ',treatmentData);
              for (var d = 0; d < treatmentData.length; d++) {
                if (daystoshow[treatmentData[d]]) {
                  daystoshow[treatmentData[d]]++;
                } else {
                  daystoshow[treatmentData[d]] = 1;
                }
              }
              excludeDays();
            });
          }
        } else {
          excludeDays();
        }
      }

      // Exclude days before deriving statistics and loading the previous
      // day's treatment context. Never mutate the underlying treatment rows.
      function excludeDays () {
        delete daystoshow[$('#rp_excludedate').val()];
        var type = $('#rp_exclude').val();
        if (!$('#rp_enableexclude').is(':checked') || !type) return daysfilter();
        var filter = type === 'sensor' ? '/sensor/i' : type;
        $.ajax('/api/v1/treatments.json?find[eventType]=' + encodeURIComponent(filter) + exclusionRange + '&count=10000', {
          headers: client.headers()
        }).done(function excludeMatchingDays (rows) {
          if (!Array.isArray(rows) || rows.length >= 10000) return unavailable();
          for (let index = 0; index < rows.length; index++) {
            const row = rows[index];
            if (!row || !row.created_at || !moment(row.created_at).isValid()) return unavailable();
            delete daystoshow[profile.applyTimezone(moment(row.created_at)).format('YYYY-MM-DD')];
          }
          daysfilter();
        }).fail(unavailable);

        function unavailable () {
          $('#pluginchartplaceholders').hide();
          $('#info').text(translate('Could not exclude events. Try a shorter date range.'));
          $('#rp_show').show();
        }
      }

      function daysfilter () {
        matchesneeded++;
        Object.keys(daystoshow).forEach(function eachDay (d) {
          var day = profile.parseInTimezone(d).day();
          if (day === 0 && $('#rp_su').is(':checked')) { daystoshow[d]++; }
          if (day === 1 && $('#rp_mo').is(':checked')) { daystoshow[d]++; }
          if (day === 2 && $('#rp_tu').is(':checked')) { daystoshow[d]++; }
          if (day === 3 && $('#rp_we').is(':checked')) { daystoshow[d]++; }
          if (day === 4 && $('#rp_th').is(':checked')) { daystoshow[d]++; }
          if (day === 5 && $('#rp_fr').is(':checked')) { daystoshow[d]++; }
          if (day === 6 && $('#rp_sa').is(':checked')) { daystoshow[d]++; }
        });
        countDays();
        addPreviousDayTreatments();
        display();
      }

      function display () {
        var count = 0;
        sorteddaystoshow = [];
        $('#info').html('<b>' + translate('Loading') + ' ...</b>');
        for (var d in daystoshow) {
          if (count < maxdays) {
            $('#info').append($('<div id="info-' + d + '"></div>'));
            count++;
            loadData(d, options, dataLoadedCallback);
          } else {
            $('#info').append($('<div>' + d + ' ' + translate('not displayed') + '.</div>'));
            delete daystoshow[d];
          }
        }
        if (count === 0) {
          // Nothing repaints the reports on this path, so the placeholders
          // stay hidden and the message is all that is on screen.
          $('#pluginchartplaceholders').css('display', 'none');
          $('#info').html('<b>' + translate('Result is empty') + '</b>');
          $('#rp_show').css('display', '');
        }
      }

      var dayscount = 0;
      var loadeddays = 0;

      function countDays () {
        for (var d in daystoshow) {
          if (Object.prototype.hasOwnProperty.call(daystoshow, d)) {
            if (daystoshow[d] === matchesneeded) {
              if (dayscount < maxdays) {
                dayscount++;
              }
            } else {
              delete daystoshow[d];
            }
          }
        }
        //console.log('Total: ', daystoshow, 'Matches needed: ', matchesneeded, 'Will be loaded: ', dayscount);
      }

      function addPreviousDayTreatments () {
        for (var d in daystoshow) {
          if (Object.prototype.hasOwnProperty.call(daystoshow, d)) {
            var day = profile.parseInTimezone(d);
            var previous = day.subtract(1, 'days');
            var formated = previous.format('YYYY-MM-DD');
            if (!daystoshow[formated]) {
              daystoshow[formated] = { treatmentsonly: true };
              dayscount++;
            }
          }
        }
        //console.log('Total: ', daystoshow, 'Matches needed: ', matchesneeded, 'Will be loaded: ', dayscount);
      }

      var incompleteDay;
      function dataLoadedCallback (day, failed) {
        if (failed) incompleteDay = day;
        loadeddays++;
        if (!daystoshow[day].treatmentsonly) {
          sorteddaystoshow.push(day);
        }
        if (loadeddays === dayscount) {
          if (incompleteDay) {
            // An aborted load can leave treatment-only context days in the
            // cache. A retry must fetch all datasets for any newly selected day.
            datastorage = {};
            $('#pluginchartplaceholders').hide();
            $('#info').text(translate('Could not load complete report data for') + ' ' + incompleteDay);
            $('#rp_show').show();
            return;
          }
          sorteddaystoshow.sort();
          var dFrom = sorteddaystoshow[0];
          var dTo = sorteddaystoshow[(sorteddaystoshow.length - 1)];

          if (options.order === report_plugins.consts.ORDER_NEWESTONTOP) {
            sorteddaystoshow.reverse();
          }
          loadProfileSwitch(dFrom, function loadProfileSwitchCallback () {
            loadProfilesRange(dFrom, dTo, sorteddaystoshow.length, function loadProfilesCallback () {
              $('#info > b').html('<b>' + translate('Rendering') + ' ...</b>');
              window.setTimeout(function() {
                showreports(options);
              }, 0);
            });
          });
        }
      }

      $('#rp_show').css('display', 'none');
      daystoshow = {};
      // New data is being loaded for this (possibly new) time range, so any
      // previously rendered tabs are now stale and must be redrawn on demand.
      renderedPlugins = {};
      lastShownOptions = null;

      datefilter();
      return maybePrevent(event);
    }

    function showreports (options) {
      lastShownOptions = options;
      $('#pluginchartplaceholders').css('display', '');

      // prepare some data used in more reports
      datastorage.allstatsrecords = [];
      datastorage.allpentagonrecords = [];
      datastorage.alldays = 0;
      sorteddaystoshow.forEach(function eachDay (day) {
        if (!daystoshow[day].treatmentsonly) {
          datastorage.allstatsrecords = datastorage.allstatsrecords.concat(datastorage[day].statsrecords);
          datastorage.allpentagonrecords = datastorage.allpentagonrecords.concat(datastorage[day].pentagonrecords || datastorage[day].statsrecords);
          datastorage.alldays++;
        }
      });
      options.maxInsulinValue = maxInsulinValue;
      options.maxCarbsValue = maxCarbsValue;
      options.maxDailyCarbsValue = maxDailyCarbsValue;

      datastorage.treatments = [];
      datastorage.devicestatus = [];
      datastorage.combobolusTreatments = [];
      datastorage.tempbasalTreatments = [];
      Object.keys(daystoshow).forEach(function eachDay (day) {
        datastorage.treatments = datastorage.treatments.concat(datastorage[day].treatments);
        datastorage.devicestatus = datastorage.devicestatus.concat(datastorage[day].devicestatus);
        datastorage.combobolusTreatments = datastorage.combobolusTreatments.concat(datastorage[day].combobolusTreatments);
        datastorage.tempbasalTreatments = datastorage.tempbasalTreatments.concat(datastorage[day].tempbasalTreatments);
      });
      datastorage.tempbasalTreatments = Nightscout.client.ddata.processDurations(datastorage.tempbasalTreatments);
      datastorage.treatments.sort(function sort (a, b) { return a.mills - b.mills; });

      for (var d in daystoshow) {
        if (Object.prototype.hasOwnProperty.call(daystoshow, d)) {
          if (daystoshow[d].treatmentsonly) {
            delete daystoshow[d];
            delete datastorage[d];
          }
        }
      }

      report_plugins.eachPlugin(function(plugin) {
        // jquery plot doesn't draw to hidden div
        $('#' + plugin.name + '-placeholder').css('display', '');

        var onDemand = ['daytoday', 'treatments', 'weektoweek', 'loopalyzer'].includes(plugin.name);
        if (!onDemand || $('#' + plugin.name).hasClass('selected')) {
          plugin.report(datastorage, sorteddaystoshow, options);
          renderedPlugins[plugin.name] = true;
        }

        if (!$('#' + plugin.name).hasClass('selected')) {
          $('#' + plugin.name + '-placeholder').css('display', 'none');
        }
      });

      $('#info').html('');
      $('#rp_show').css('display', '');
    }

    function setDataRange (event, days, preset = {}) {
      var today = moment();
      var calendar = client.sbx?.data?.profile;
      if (calendar?.data && calendar.applyTimezone) today = calendar.applyTimezone(today);
      // Keep the existing rolling ranges. The additional week shortcuts
      // select complete Monday–Sunday weeks, including across DST changes.
      var end = preset.weeks ? today.startOf('isoWeek').subtract(7 * preset.weeks - 6, 'days')
        : today.subtract(Number(preset.ago || 0), 'days');
      $('#rp_to').val(end.format('YYYY-MM-DD'));
      $('#rp_from').val(end.subtract(days - 1, 'days').format('YYYY-MM-DD'));
      return maybePrevent(event);
    }

    function switchreport_handler (event) {
      var id = $(this).attr('id');

      $('.menutab').removeClass('selected');
      $('#' + id).addClass('selected');

      $('.tabplaceholder').css('display', 'none');
      $('#' + id + '-placeholder').css('display', '');

      // Lazily render this tab from the already-loaded data the first time it is
      // viewed. The heavy per-day reports (daytoday, weektoweek, treatments,
      // loopalyzer) are skipped during the initial render for speed; this draws
      // them on demand without reloading. Tabs already drawn for the current
      // time range are left as-is.
      maybeRenderPlugin(id);

      return maybePrevent(event);
    }

    function maybeRenderPlugin (name) {
      if (renderedPlugins[name]) { return; } // already drawn for the current data
      if (!lastShownOptions || !sorteddaystoshow.length) { return; } // no data loaded yet
      var plugin = report_plugins(name);
      if (!plugin || typeof plugin.report !== 'function') { return; }

      // Mark as rendered synchronously so a rapid second click on the same tab
      // (before the deferred render fires) cannot queue a duplicate draw.
      renderedPlugins[name] = true;
      $('#info').html('<b>' + translate('Rendering') + ' ...</b>');
      // Defer so the tab switch paints first; the placeholder is already visible
      // (jquery.plot will not draw into a hidden div).
      window.setTimeout(function renderOnDemand () {
        try {
          plugin.report(datastorage, sorteddaystoshow, lastShownOptions);
        } catch (err) {
          renderedPlugins[name] = false; // allow a retry on the next activation
          console.error('On-demand render of ' + name + ' failed', err);
        }
        $('#info').html('');
      }, 0);
    }

    function loadData (day, options, callback) {
      // check for loaded data
      if ((options.openAps || options.predicted || options.iob || options.cob) && datastorage[day] && !datastorage[day].devicestatus.length) {
        // OpenAPS requested but data not loaded. Load anyway ...
      } else if (datastorage[day] && day !== moment().format('YYYY-MM-DD')) {
        callback(day);
        return;
      }
      // patientData = [actual, predicted, mbg, treatment, cal, devicestatusData];
      var data = {};
      var cgmData = []
        , mbgData = []
        , calData = [];
      var startOfDay = client.sbx.data.profile.parseInTimezone(day);
      var from = startOfDay.valueOf();
      var to = startOfDay.clone().add(1, 'day').valueOf();

      function loadCGMData () {
        if (daystoshow[day].treatmentsonly) {
          data.sgv = [];
          data.mbg = [];
          data.cal = [];
          return $.Deferred().resolve();
        }
        $('#info-' + day).html('<b>' + translate('Loading CGM data of') + ' ' + day + ' ...</b>');
        var query = '?find[date][$gte]=' + from + '&find[date][$lt]=' + to + '&count=10000';
        return $.ajax('/api/v1/entries.json' + query, {
          cache: false
          , headers: client.headers()
          , success: function(xhr) {
            xhr.forEach(function(element) {
              if (element) {
                if (element.mbg) {
                  mbgData.push({
                    y: element.mbg
                    , mills: element.date
                    , d: element.dateString
                    , device: element.device
                  });
                } else if (element.sgv) {
                  cgmData.push({
                    y: element.sgv
                    , mills: element.date
                    , d: element.dateString
                    , device: element.device
                    , filtered: element.filtered
                    , unfiltered: element.unfiltered
                    , noise: element.noise
                    , rssi: element.rssi
                    , sgv: element.sgv
                  });
                } else if (element.type === 'cal') {
                  calData.push({
                    mills: element.date + 1
                    , d: element.dateString
                    , scale: element.scale
                    , intercept: element.intercept
                    , slope: element.slope
                  });
                }
              }
            });
            // Preserve CGM observations for the pentagon before the legacy
            // one-minute filter, which can discard genuine fast samples.
            data.pentagonrecords = cgmData.map(function(entry) {
              return {displayTime: new Date(entry.mills), bgValue: Number(entry.y), device: entry.device};
            });
            // sometimes cgm contains duplicates.  uniq it.
            data.sgv = cgmData.slice();
            data.sgv.sort(function(a, b) { return a.mills - b.mills; });
            data.sgv = uniqSgv(data.sgv);
            data.mbg = mbgData.slice();
            data.mbg.sort(function(a, b) { return a.mills - b.mills; });
            data.cal = calData.slice();
            data.cal.sort(function(a, b) { return a.mills - b.mills; });
          }
        });
      }

      function loadTreatmentData () {
        $('#info-' + day).html('<b>' + translate('Loading treatments data of') + ' ' + day + ' ...</b>');
        // A full page can end in the middle of a timestamp shared by many
        // records. Re-read the same half-open window with one overflow row.
        // Replace the first response entirely so ties cannot be lost or doubled.
        const url = '/api/v1/treatments.json?find[created_at][$gte]=' + new Date(from).toISOString() +
          '&find[created_at][$lt]=' + new Date(to).toISOString() + '&count=';
        const read = count => $.ajax(url + count, { headers: client.headers(), cache: false });
        return read(1000).then(rows => rows.length === 1000 ? read(10001) : rows).then(rows => {
          if (!Array.isArray(rows) || rows.length > 10000) return $.Deferred().reject();
          rows.forEach(t => { t.mills = new Date(t.timestamp || t.created_at).getTime(); });
          data.treatments = rows.sort((a, b) => a.mills - b.mills);
          const events = type => rows.filter(t => t.eventType === type);
          data.combobolusTreatments = events('Combo Bolus');
          data.tempbasalTreatments = events('Temp Basal');
          data.profileSwitchTreatments = events('Profile Switch');
        });
      }

      function loadDevicestatusData () {
        if (daystoshow[day].treatmentsonly) {
          data.devicestatus = [];
          return $.Deferred().resolve();
        }
        if (options.iob || options.cob || options.openAps || options.predicted) {
          $('#info-' + day).html('<b>' + translate('Loading device status data of') + ' ' + day + ' ...</b>');
          var tquery = '?find[created_at][$gte]=' + new Date(from).toISOString() + '&find[created_at][$lt]=' + new Date(to).toISOString() + '&count=10000';
          return $.ajax('/api/v1/devicestatus.json' + tquery, {
            headers: client.headers()
            , success: function(xhr) {
              data.devicestatus = xhr.map(function(devicestatus) {
                devicestatus.mills = new Date(devicestatus.timestamp || devicestatus.created_at).getTime();
                return devicestatus;
              });
            }
          });
        } else {
          data.devicestatus = [];
          return $.Deferred().resolve();
        }
      }

      $.when(loadCGMData(), loadTreatmentData(), loadDevicestatusData()).done(function() {
        $('#info-' + day).html('<b>' + translate('Processing data of') + ' ' + day + ' ...</b>');
        datastorage.profileSwitchTreatments = (datastorage.profileSwitchTreatments || []).concat(data.profileSwitchTreatments);
        processData(data, day, options, callback);
      }).fail(function incomplete () { callback(day, true); });
    }

    function loadProfileSwitch (from, callback) {
      $('#info > b').html('<b>' + translate('Loading profile switch data') + ' ...</b>');
      var tquery = '?find[eventType]=Profile Switch' + '&find[created_at][$lte]=' + new Date(from).toISOString() + '&count=1';
      $.ajax('/api/v1/treatments.json' + tquery, {
        headers: client.headers()
        , success: function(xhr) {
          var treatmentData = xhr.map(function(treatment) {
            var timestamp = new Date(treatment.timestamp || treatment.created_at);
            treatment.mills = timestamp.getTime();
            return treatment;
          });
          if (!datastorage.profileSwitchTreatments)
            datastorage.profileSwitchTreatments = [];
          datastorage.profileSwitchTreatments = datastorage.profileSwitchTreatments.concat(treatmentData);
          datastorage.profileSwitchTreatments.sort(function(a, b) { return a.mills - b.mills; });
        }
      }).done(function() {
        callback();
      });
    }

    function loadProfilesRange (dateFrom, dateTo, dayCount, callback) {
      $('#info > b').html('<b>' + translate('Loading profile range') + ' ...</b>');

      $.when(
          loadProfilesRangeCore(dateFrom, dateTo, dayCount)
          , loadProfilesRangePrevious(dateFrom)
          , loadProfilesRangeNext(dateTo)
        )
        .done(callback)
        .fail(function() {
          datastorage.profiles = [];
        });
    }

    function loadProfilesRangeCore (dateFrom, dateTo) {
      $('#info > b').html('<b>' + translate('Loading core profiles') + ' ...</b>');

      //The results must be returned in descending order to work with key logic in routines such as getCurrentProfile
      var tquery = '?find[startDate][$gte]=' + new Date(dateFrom).toISOString() + '&find[startDate][$lte]=' + new Date(dateTo).toISOString() + '&sort[startDate]=-1&count=1000';

      return $.ajax('/api/v1/profiles' + tquery, {
        headers: client.headers()
        , async: false
        , success: function(records) {
          datastorage.profiles = records;
        }
      });
    }

    function loadProfilesRangePrevious (dateFrom) {
      $('#info > b').html('<b>' + translate('Loading previous profile') + ' ...</b>');

      //Find first one before the start date and add to datastorage.profiles
      var tquery = '?find[startDate][$lt]=' + new Date(dateFrom).toISOString() + '&sort[startDate]=-1&count=1';

      return $.ajax('/api/v1/profiles' + tquery, {
        headers: client.headers()
        , async: false
        , success: function(records) {
          records.forEach(function(r) {
            datastorage.profiles.push(r);
          });
        }
      });
    }

    function loadProfilesRangeNext (dateTo) {
      $('#info > b').html('<b>' + translate('Loading next profile') + ' ...</b>');

      //Find first one after the end date and add to datastorage.profiles
      var tquery = '?find[startDate][$gt]=' + new Date(dateTo).toISOString() + '&sort[startDate]=1&count=1';

      return $.ajax('/api/v1/profiles' + tquery, {
        headers: client.headers()
        , async: false
        , success: function(records) {
          records.forEach(function(r) {
            //must be inserted as top to maintain profiles being sorted by date in descending order
            datastorage.profiles.unshift(r);
          });
        }
      });
    }

    function processData (data, day, options, callback) {
      if (daystoshow[day].treatmentsonly) {
        datastorage[day] = data;
        $('#info-' + day).html('');
        callback(day);
        return;
      }
      // treatments
      data.dailyCarbs = 0;
      data.dailyProtein = 0;
      data.dailyFat = 0;

      data.treatments.forEach(function(d) {
        if (parseFloat(d.insulin) > maxInsulinValue) {
          maxInsulinValue = parseFloat(d.insulin);
        }
        if (parseFloat(d.carbs) > maxCarbsValue) {
          maxCarbsValue = parseFloat(d.carbs);
        }
        if (d.carbs) {
          data.dailyCarbs += Number(d.carbs);
        }
        if (d.protein) {
          data.dailyProtein += Number(d.protein);
        }
        if (d.fat) {
          data.dailyFat += Number(d.fat);
        }
      });
      if (data.dailyCarbs > maxDailyCarbsValue) {
        maxDailyCarbsValue = data.dailyCarbs;
      }

      var cal = data.cal[data.cal.length - 1];
      var temp1 = [];
      var rawbg = client.rawbg;
      if (cal) {
        temp1 = data.sgv.map(function(entry) {
          entry.mgdl = entry.y; // value names changed from enchilada
          var rawBg = rawbg.calc(entry, cal);
          return { mills: entry.mills, date: new Date(entry.mills - 2 * 1000), y: rawBg, sgv: client.utils.scaleMgdl(rawBg), color: 'gray', type: 'rawbg', filtered: entry.filtered, unfiltered: entry.unfiltered };
        }).filter(function(entry) { return entry.y > 0 });
      }
      var temp2 = data.sgv.map(function(obj) {
        return { mills: obj.mills, date: new Date(obj.mills), y: obj.y, sgv: client.utils.scaleMgdl(obj.y), color: sgvToColor(client.utils.scaleMgdl(obj.y), options), type: 'sgv', device: obj.device, noise: obj.noise, filtered: obj.filtered, unfiltered: obj.unfiltered };
      });
      data.sgv = [].concat(temp1, temp2);

      //Add MBG's also, pretend they are SGV's
      data.sgv = data.sgv.concat(data.mbg.map(function(obj) { return { date: new Date(obj.mills), y: obj.y, sgv: client.utils.scaleMgdl(obj.y), color: 'red', type: 'mbg', device: obj.device } }));

      // Cover the complete local day, including 23/25-hour DST transitions.
      var startOfDay = client.sbx.data.profile.parseInTimezone(day);
      var from = startOfDay.toDate();
      var to = startOfDay.clone().add(1, 'day').toDate();
      data.sgv.push({ date: from, y: 40, sgv: 40, color: 'transparent', type: 'rawbg' });
      data.sgv.push({ date: to, y: 40, sgv: 40, color: 'transparent', type: 'rawbg' });

      // clear error data. we don't need it to display them
      data.sgv = data.sgv.filter(function(d) {
        if (d.y < 39) {
          return false;
        }
        return true;
      });
      data.sgv = data.sgv.map(function eachSgv (sgv) {
        var status = data.devicestatus.find(function(d) {
          return d.mills >= sgv.mills && d.mills < sgv.mills + 5 * 60 * 1000;
        });

        if (status && status.openaps) {
          sgv.openaps = status.openaps;
        }
        return sgv;
      });

      // for other reports
      data.statsrecords = data.sgv.filter(function(r) {
        if (r.type) {
          return r.type === 'sgv';
        } else {
          return true;
        }
      }).map(function(r) {
        var ret = {};
        ret.sgv = parseFloat(r.sgv);
        ret.bgValue = parseInt(r.y);
        ret.displayTime = r.date;
        ret.device = r.device;
        return ret;
      });

      datastorage[day] = data;
      $('#info-' + day).html('');
      callback(day);
    }

    function maybePrevent (event) {
      if (event) {
        event.preventDefault();
      }
      return false;
    }
  });
};

module.exports = init;
