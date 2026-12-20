'use strict';

const assert = require('node:assert/strict');
const moment = require('moment-timezone');
const { createSecureDOM } = require('./fixtures/secure-jsdom');
const { installDomGlobals, restoreDomGlobals } = require('./fixtures/dom-globals');

describe('report treatment history', function () {
  let state;
  afterEach(function () { restoreDomGlobals(state); });

  async function load (count, failRetry = false) {
    const env = createSecureDOM('<input id="rp_from"><input id="rp_to"><input id="rp_targetlow"><input id="rp_targethigh">' +
      '<input type="checkbox" checked id="rp_enabledate"><input type="checkbox" checked id="rp_we">' +
      '<button id="rp_show"></button><div id="info"></div><div id="pluginchartplaceholders"></div>');
    state = installDomGlobals(env);
    const $ = env.window.$;
    const day = '2025-01-01';
    const requests = [];
    let rendered;
    const profile = { parseInTimezone: value => moment.utc(value), applyTimezone: value => value };
    env.window.Nightscout = {
      client: {
        init: ready => ready(), ctx: { moment }, sbx: { data: { profile } }, profilefunctions: profile
        , settings: { units: 'mg/dl', theme: '2014', thresholds: { bgTargetBottom: 80, bgTargetTop: 180 } }
        , utils: { scaleMgdl: value => value }, headers: () => ({ channel: 'report' })
        , careportal: {}, translate: value => value, ddata: { processDurations: rows => rows }
      }
      , report_plugins_preinit: () => ({
        addHtmlFromPlugins () {}, consts: { scaleYFromSettings: () => 'linear' }
        , eachPlugin: visit => visit({ name: 'stats', report: data => { rendered = data[day]; } })
      })
    };
    $.ajax = function request (path, options) {
      const url = new URL(path, 'http://localhost');
      const reply = $.Deferred();
      let rows = [];
      if (url.pathname === '/api/v1/treatments.json' && url.searchParams.get('find[created_at][$gte]') === day + 'T00:00:00.000Z') {
        assert.equal(options.headers.channel, 'report');
        assert.equal(url.searchParams.get('find[created_at][$lt]'), '2025-01-02T00:00:00.000Z');
        const limit = Number(url.searchParams.get('count'));
        requests.push(limit);
        if (failRetry && requests.length > 1) return reply.reject();
        // A boundary shared by many records cannot be paged by time alone.
        rows = Array.from({ length: Math.min(count, limit) }, (_, i) => ({
          created_at: day + 'T01:00:00Z', eventType: 'Note', _id: String(i), carbs: i === count - 1 ? 12 : 0
        }));
      }
      if (options.success) options.success(rows);
      return reply.resolve(rows);
    };
    require('../lib/report/reportclient')();
    $('#rp_from, #rp_to').val(day);
    env.window.Nightscout.report_plugins.show();
    const deadline = Date.now() + 1500;
    while ($('#rp_show').css('display') === 'none') {
      assert.ok(Date.now() < deadline, 'Show becomes available again');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    return { rendered, requests, message: $('#info').text(), visible: $('#pluginchartplaceholders').css('display') !== 'none' };
  }

  for (const count of [999, 1000, 1001, 10000]) {
    it('uses every one of ' + count + ' tied treatments once', async function () {
      const { rendered, requests } = await load(count);
      assert.equal(rendered.treatments.length, count);
      assert.equal(new Set(rendered.treatments.map(row => row._id)).size, count);
      assert.equal(rendered.dailyCarbs, 12);
      assert.equal(requests.length, count < 1000 ? 1 : 2);
    });
  }

  for (const failed of [false, true]) {
    it('withholds the report on ' + (failed ? 'a failed retry' : 'an oversized day'), async function () {
      const result = await load(10001, failed);
      assert.equal(result.visible, false);
      assert.equal(result.rendered, undefined);
      assert.match(result.message, /2025-01-01/);
    });
  }
});
