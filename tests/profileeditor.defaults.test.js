'use strict';

const assert = require('assert');
const moment = require('moment-timezone');
const createSecureDOM = require('./fixtures/secure-jsdom').createSecureDOM;
const globals = require('./fixtures/dom-globals');

describe('Profile editor loading and incomplete values', function () {
  let state, env, $, writes, alerts;

  function openEditor (respond, { timeFormat = 24, save = () => {} } = {}) {
    delete global.window;
    delete global.document;
    env = createSecureDOM('<html><body><form id="pe_form"><button type="submit">Save</button>' +
      '<span class="pe_status"></span>' +
      '<select id="pe_profiles"></select><select id="pe_timezone"></select>' +
      '<select id="pe_databaserecords"></select>' +
      ['pe_time', 'pe_date', 'pe_profile_name', 'pe_dia', 'pe_hr'].map(id => '<input id="' + id + '">').join('') +
      ['pe_basal_placeholder', 'pe_ic_placeholder', 'pe_isf_placeholder', 'pe_targetbg_placeholder'].map(id => '<div id="' + id + '"></div>').join('') +
      '</form></body></html>');
    state = globals.installDomGlobals(env);
    $ = env.window.$;
    $.fx.off = true;
    writes = [];
    alerts = [];
    env.window.alert = message => alerts.push(message);
    env.window.Nightscout = { client: {
      ctx: { moment, timezones: ['UTC'] },
      headers: () => ({}), init: callback => callback(),
      hashauth: { isAuthenticated: () => true },
      profilefunctions: require('../lib/profilefunctions')(null, { moment }),
      settings: { customTitle: 'Test', units: 'mg/dl', timeFormat,
        extendedSettings: { profile: { history: true, multiple: true } } },
      translate: value => value,
      utils: { cloneDeep: value => JSON.parse(JSON.stringify(value)),
        mergeInputTime: (time, date) => date + 'T' + time + ':00Z' }
    } };
    $.ajax = function (url, options) {
      if (typeof url === 'object') {
        writes.push(JSON.parse(url.data));
        const answer = $.Deferred();
        save(answer);
        return answer.promise();
      }
      const deferred = $.Deferred();
      deferred.done(options.success).fail(options.error);
      respond(deferred);
      return deferred.promise();
    };
    require('../lib/profile/profileeditor')();
  }

  afterEach(function () {
    delete require.cache[require.resolve('../lib/profile/profileeditor')];
    globals.restoreDomGlobals(state);
  });

  it('reports that defaults are in use when no record is stored', function () {
    openEditor(response => response.resolve([]));
    assert.strictEqual($('.pe_status').text(), 'Default values used.');
    assert.strictEqual($('#pe_dia').val(), '3');
    assert.strictEqual(writes.length, 0);
  });

  it('keeps editing and submission disabled until the fetch succeeds', function () {
    let response;
    openEditor(pending => { response = pending; });
    assert.strictEqual($('#pe_form :input:enabled').length, 0);
    const submit = $.Event('submit');
    $('#pe_form').trigger(submit);
    assert.strictEqual(submit.isDefaultPrevented(), true);
    assert.strictEqual(writes.length, 0);
    response.resolve([]);
    assert.strictEqual($('#pe_dia').prop('disabled'), false);
    assert.strictEqual($('#pe_form button').prop('disabled'), false);
    assert.strictEqual($('#pe_dia').val(), '3');
  });

  it('keeps the editor disabled without inventing a profile after a failed fetch', function () {
    openEditor(response => response.reject());
    assert.strictEqual($('.pe_status').text(), 'Your profile could not be loaded. Reload before editing.');
    assert.strictEqual($('#pe_dia').val(), '');
    assert.strictEqual($('#pe_profiles option').length, 0);
    assert.strictEqual($('#pe_basal_val_0').length, 0);
    assert.strictEqual($('#pe_form :input:enabled').length, 0);
    const submit = $.Event('submit');
    $('#pe_form').trigger(submit);
    assert.strictEqual(submit.isDefaultPrevented(), true);
    $('#pe_form button').trigger('click');
    assert.strictEqual(writes.length, 0);
    assert.deepStrictEqual(alerts, []);
  });

  it('refuses to save while a clinical field is still empty', function () {
    openEditor(response => response.resolve([]));
    $('#pe_dia').val('');
    $('#pe_form button').trigger('click');
    assert.strictEqual(writes.length, 0);
    assert.deepStrictEqual(alerts, ['Enter every profile value before saving.']);
  });

  it('saves normally once every field carries a value', function () {
    openEditor(response => response.resolve([]));
    $('#pe_form button').trigger('click');
    assert.strictEqual(writes.length, 1);
    assert.strictEqual(alerts.length, 0);
  });

  it('preserves fetched values and allows saving an existing profile', function () {
    const profile = require('../lib/client-core').profileEditor.buildDefaultProfile();
    profile.dia = 5;
    openEditor(response => response.resolve([{
      defaultProfile: 'Existing', store: { Existing: profile },
      startDate: '2026-01-01T00:00:00Z'
    }]));
    assert.strictEqual($('.pe_status').text(), 'Values loaded.');
    assert.strictEqual($('#pe_dia').val(), '5');
    assert.strictEqual($('#pe_form button').prop('disabled'), false);
    $('#pe_form button').trigger('click');
    assert.strictEqual(writes.length, 1);
    assert.strictEqual(writes[0].store.Existing.dia, 5);
  });

  // Rows are written '06:15=2': the start and the value. Synthetic values only.
  const parse = rows => rows.map(text => ({ time: text.split('=')[0], value: Number(text.split('=')[1]) }));
  const print = rows => rows.map(row => row.time + '=' + row.value);

  function openProfile (fields, options) {
    const profile = { ...require('../lib/client-core').profileEditor.buildDefaultProfile(), ...fields };
    openEditor(response => response.resolve([{ defaultProfile: 'Default', store: { Default: profile },
      startDate: '2026-01-01T00:00:00Z' }]), options);
  }

  // The two row builders of the page: a rate row and a target row.
  const kinds = {
    basal: { id: 'pe_basal', add: 'addsingle', del: 'delsingle', value: '#pe_basal_val_' },
    target_low: { id: 'pe_targetbg', add: 'addtargetbg', del: 'deltargetbg', value: '#pe_targetbg_low_' }
  };
  for (const [name, kind] of Object.entries(kinds)) {
    describe('start times of ' + name + ' rows', function () {
      const open = (rows, options) => openProfile(name === 'basal' ? { basal: parse(rows) }
        : { target_low: parse(rows), target_high: parse(rows) }, options);
      const select = i => $('#' + kind.id + '_from_' + i);
      const offered = i => select(i).find('option').toArray().map(option => option.value);
      const move = (i, time) => select(i).val(time).trigger('change');
      const click = (what, i) => $('#' + kind.id + '_placeholder .' + kind[what] + '[pos=' + i + ']').trigger('click');
      const fill = (i, value) => { $(kind.value + i).val(value); if (name !== 'basal') $('#pe_targetbg_high_' + i).val(value); };
      function saved () {
        $('#pe_form button').trigger('click');
        assert.strictEqual(writes.length, 1);
        const profile = writes[0].store.Default;
        if (name !== 'basal') assert.deepStrictEqual(profile.target_high, profile.target_low);
        return print(profile[name]);
      }

      const rows = ['00:00=1', '06:15=2', '09:00=3'];
      for (const [does, edit, expected] of [
        ['opened and saved unchanged', () => {}, rows]
        , ['a later row moved', () => move(2, '10:30'), ['00:00=1', '06:15=2', '10:30=3']]
        , ['the row itself moved', () => move(1, '07:00'), ['00:00=1', '07:00=2', '09:00=3']]
        , ['a row added after it', () => { click('add', 2); fill(2, 4); }, ['00:00=1', '06:15=2', '06:30=4', '09:00=3']]
        , ['a row added before it', () => { click('add', 1); fill(1, 4); }, ['00:00=1', '00:30=4', '06:15=2', '09:00=3']]
        , ['a row added at the end', () => { click('add', 3); fill(3, 4); }, rows.concat('09:30=4')]
        , ['the row itself deleted', () => click('del', 1), ['00:00=1', '09:00=3']]
        , ['a later row deleted', () => click('del', 2), ['00:00=1', '06:15=2']]
        , ['the first row deleted', () => click('del', 0), ['00:00=2', '09:00=3']]
      ]) {
        it('keeps a row at 06:15: ' + does, function () {
          open(rows);
          edit();
          assert.deepStrictEqual(saved(), expected);
          assert.deepStrictEqual(alerts, []);
        });
      }

      it('offers its own time in order, on that row only', function () {
        open(rows);
        assert.deepStrictEqual(offered(0), ['00:00']);
        assert.deepStrictEqual(offered(1).slice(11, 14), ['06:00', '06:15', '06:30']);
        assert.strictEqual(offered(1).length, 48);
        assert.deepStrictEqual(offered(2).slice(0, 2), ['06:30', '07:00']);
      });

      it('an earlier row changed: it stays while it is later, else moves to the next half hour', function () {
        const list = ['00:00=1', '03:00=2', '06:15=3', '06:20=4'];
        open(list);
        move(1, '06:00');
        assert.strictEqual(select(2).val(), '06:15');
        move(1, '06:30');
        assert.deepStrictEqual(saved(), ['00:00=1', '06:30=2', '07:00=3', '07:30=4']);
      });

      it('keeps two rows between the same half hours', function () {
        const list = ['00:00=1', '06:10=2', '06:20=3', '07:00=4'];
        open(list);
        assert.deepStrictEqual(offered(2).slice(0, 2), ['06:20', '06:30']);
        assert.deepStrictEqual(saved(), list);
      });

      for (const [timeFormat, label] of [[12, '6:15 AM'], [24, '06:15']]) {
        it('shows the time in the ' + timeFormat + '-hour format', function () {
          open(rows, { timeFormat });
          assert.strictEqual(select(1).find('option:selected').text(), label);
          assert.deepStrictEqual(saved(), rows);
        });
      }

      for (const [does, list, edit] of [
        ['added after 23:30', ['00:00=1', '23:30=2'], () => click('add', 2)]
        , ['added after 23:45', ['00:00=1', '23:45=2'], () => click('add', 2)]
        , ['added so that 23:30 has to move', ['00:00=1', '23:00=2', '23:30=3'], () => click('add', 2)]
        , ['changed so that a later row has to move', ['00:00=1', '06:15=2', '09:00=3'], () => move(1, '23:30')]
      ]) {
        it('makes no change when no start is left: ' + does, function () {
          open(list);
          fill(1, 7);
          edit();
          assert.strictEqual(alerts.length, 1);
          assert.match(alerts[0], /no start time left/);
          assert.deepStrictEqual(saved(), list.map((row, i) => i === 1 ? row.replace(/=.*/, '=7') : row));
        });
      }

      it('shows the start of a row that has only timeAsSeconds, and leaves an unreadable one empty', function () {
        const list = [{ time: '00:00', value: 1 }, { timeAsSeconds: 22500, value: 2 }, { time: 'noon', value: 3 }, { time: '15:45', value: 4 }];
        openProfile(name === 'basal' ? { basal: list } : { target_low: list, target_high: structuredClone(list) });
        assert.deepStrictEqual(saved(), ['00:00=1', '06:15=2', 'null=3', '15:45=4']);
      });
    });
  }

  for (const [does, xhr, shown] of [
    ['the server\'s message, as text', { responseJSON: { message: 'store.<b>A</b>.basal[1] needs a start' } }, 'store.<b>A</b>.basal[1] needs a start']
    , ['the status without a message', {}, 'error']
    , ['the status when the message is not text', { responseJSON: { message: { a: 1 } } }, 'error']
  ]) {
    it('a failed save shows ' + does, function () {
      openEditor(response => response.resolve([]), { save: answer => answer.reject(xhr, 'error', 'Bad Request') });
      $('#pe_form button').trigger('click');
      assert.strictEqual($('.pe_status').text(), shown);
      assert.strictEqual($('.pe_status b').length, 0);
    });
  }
});
