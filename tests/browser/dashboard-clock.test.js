'use strict';

const assert = require('node:assert/strict');
const {withPage} = require('./fixture');
const {createPageFixture, hash} = require('../fixtures/page-startup/server');

describe('Dashboard seconds clock', function () {
  const now = Date.parse('2026-01-01T14:05:06.250Z');
  let fixture;
  before(async function () {
    fixture = await createPageFixture({enable: 'bgnow', theme: require('../../lib/settings')().theme, payload: {
      sgvs: [{mgdl: 123, mills: now, direction: 'Flat', type: 'sgv'}],
      treatments: [], profiles: [], devicestatus: []
    }});
  });
  after(async function () {if (fixture) await new Promise(resolve => fixture.io.close(resolve));});

  it('opens modern by default, preserves a saved classic choice, and resets to the server default', async function () {
    await withPage(fixture.origin, async ({page}) => {
      await page.clock.setFixedTime(new Date(now));
      await page.addInitScript(hash => localStorage.setItem('apisecrethash', hash), hash);
      async function ready(theme) {
        await page.waitForFunction(theme => window.Nightscout?.client?.settings?.theme === theme &&
          document.querySelector('.currentBG')?.textContent.trim() === '123', theme);
        assert.equal(await page.locator('html').evaluate(html => html.classList.contains('modern-ui')), theme === 'immersive');
        if (theme === '2014') {
          await page.locator('.majorPills .pill.delta').waitFor();
          assert.equal(await page.locator('.majorPills .pill.delta label').textContent(), 'mg/dl');
        }
        await page.locator('#drawerToggle').click();
        assert.equal(await page.locator('#theme-' + theme + '-browser').isChecked(), true);
      }
      await page.goto(fixture.origin);
      await ready('immersive');
      await page.locator('#theme-2014-browser').check();
      await Promise.all([page.waitForEvent('load'), page.locator('#save').click()]);
      await ready('2014');
      await page.reload();
      await ready('2014');
      await Promise.all([page.waitForEvent('load'), page.locator('#useDefaults').click()]);
      await ready('immersive');
    });
  });

  it('fits the window without a vertical scroll bar, also when the title wraps', async function () {
    await withPage(fixture.origin, async ({page}) => {
      await page.clock.setFixedTime(new Date(now));
      await page.addInitScript(hash => localStorage.setItem('apisecrethash', hash), hash);
      await page.setViewportSize({width: 1440, height: 900});
      await page.goto(fixture.origin);
      await page.waitForFunction(() => document.querySelector('.currentBG')?.textContent.trim() === '123');
      const layout = () => page.evaluate(() => {
        const bottom = document.querySelector('.modern-dashboard').getBoundingClientRect().bottom;
        return {extra: document.documentElement.scrollHeight - innerHeight, gap: Math.abs(Math.round(innerHeight - bottom)),
          toolbar: document.querySelector('#toolbar').offsetHeight};
      });
      for (const [width, height] of [[1920, 1080], [1440, 900], [768, 1024]]) {
        await page.setViewportSize({width, height});
        const {extra, gap} = await layout();
        assert.deepEqual({width, extra, gap}, {width, extra: 0, gap: 0});
      }
      const single = (await layout()).toolbar;
      await page.locator('.customTitle').evaluate(title => {title.textContent = 'A long site name '.repeat(8);});
      const wrapped = await layout();
      assert.ok(wrapped.toolbar > single, 'the title wraps');
      assert.deepEqual([wrapped.extra, wrapped.gap], [0, 0]);
    });
  });

  for (const units of ['mg/dl', 'mmol']) {
    it('shows units once before the first delta and keeps a zero delta in ' + units, async function () {
      await withPage(fixture.origin, async ({page}) => {
        await page.setViewportSize({width: 390, height: 844});
        // A five-minute jump after connection can expire Socket.IO's heartbeat.
        // Hold the clock at the second reading throughout this live update.
        const next = now + 300000;
        await page.clock.setFixedTime(new Date(next));
        await page.addInitScript(({hash, units}) => {
          localStorage.setItem('apisecrethash', hash);
          localStorage.setItem('units', units);
        }, {hash, units});
        await page.goto(fixture.origin);
        await page.waitForFunction(first => window.Nightscout?.client?.latestSGV?.mills === first, now);
        const unit = units === 'mmol' ? 'mmol/L' : 'mg/dL';
        await page.locator('.modern-glucose-unit').waitFor();
        assert.equal(await page.locator('.modern-glucose-unit').textContent(), unit);
        const delta = page.locator('.majorPills .pill.delta');
        await delta.waitFor({state: 'attached'});
        await delta.waitFor({state: 'hidden', timeout: 5000});
        fixture.io.emit('dataUpdate', {
          sgvs: [now, next].map(mills => ({mgdl: 123, mills, direction: 'Flat', type: 'sgv'})),
          treatments: [], profiles: [], devicestatus: []
        });
        await delta.waitFor({timeout: 5000});
        assert.match(await delta.locator('em').textContent(), /^\+0(\.0)?$/);
        assert.equal((await delta.locator('label').textContent()).toLowerCase(), unit.toLowerCase());
      });
    });
  }

  for (const theme of ['2014', 'immersive']) {
    for (const timeFormat of [12, 24]) {
      it('ticks only the clock and persists the setting in ' + theme + ' at ' + timeFormat + ' hours', async function () {
        await withPage(fixture.origin, async ({page}) => {
          await page.clock.setFixedTime(new Date(now));
          await page.addInitScript(({hash, theme, timeFormat}) => {
            localStorage.setItem('apisecrethash', hash);
            if (!localStorage.getItem('clock-seeded')) {
              localStorage.setItem('clock-seeded', 'true');
              localStorage.setItem('theme', theme);
              localStorage.setItem('timeFormat', String(timeFormat));
              localStorage.setItem('showSeconds', 'true');
            }
          }, {hash, theme, timeFormat});
          async function ready() {
            await page.waitForFunction(() => document.querySelector('.currentBG')?.textContent.trim() === '123');
            // Modern layout settles its initial ResizeObserver work after the
            // first data render. Do not count that as a seconds-ticker update.
            await page.evaluate(() => document.fonts.ready.then(() => new Promise(resolve =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)))));
          }
          await page.goto(fixture.origin);
          await ready();
          assert.equal(await page.locator('html').evaluate(html => html.classList.contains('modern-ui')), theme === 'immersive');
          assert.equal(await page.locator('#currentTime').textContent(), timeFormat === 24 ? '14:05:06' : '2:05:06 pm');
          await page.evaluate(() => {
            const client = window.Nightscout.client;
            const original = client.plugins.setProperties;
            window.clockMaintenance = 0;
            client.plugins.setProperties = function (...args) {
              window.clockMaintenance++;
              return original.apply(this, args);
            };
          });
          for (const second of [7, 8]) {
            await page.clock.setFixedTime(new Date(now + (second - 6) * 1000));
            await page.waitForFunction(expected => document.querySelector('#currentTime').textContent === expected,
              timeFormat === 24 ? '14:05:0' + second : '2:05:0' + second + ' pm');
          }
          assert.equal(await page.evaluate(() => window.clockMaintenance), 0,
            'Seconds ticks must not recompute chart/plugin state');

          await page.locator('#drawerToggle').click();
          assert.equal(await page.locator('#show-seconds-browser').isChecked(), true);
          // Exercise the native checkbox's keyboard interaction in both drawers.
          await page.locator('#show-seconds-browser').focus();
          await page.locator('#show-seconds-browser').press('Space');
          assert.equal(await page.locator('#show-seconds-browser').isChecked(), false);
          await page.locator('#save').click();
          // Saving reloads the page; wait for storage and the new client's setting.
          await page.waitForFunction(() => window.Nightscout?.client?.settings?.showSeconds === false &&
            localStorage.getItem('showSeconds') === 'false');
          await ready();
          assert.equal(await page.evaluate(() => window.Nightscout.client.settings.showSeconds), false);
          assert.doesNotMatch(await page.locator('#currentTime').textContent(), /\d+:\d+:\d+/);
          await page.locator('#drawerToggle').click();
          assert.equal(await page.locator('#show-seconds-browser').isChecked(), false);
          await page.locator('#show-seconds-browser').focus();
          await page.locator('#show-seconds-browser').press('Space');
          assert.equal(await page.locator('#show-seconds-browser').isChecked(), true);
          await page.locator('#save').click();
          await page.waitForFunction(() => window.Nightscout?.client?.settings?.showSeconds === true &&
            localStorage.getItem('showSeconds') === 'true');
          await ready();
          assert.equal(await page.evaluate(() => window.Nightscout.client.settings.showSeconds), true);
          assert.equal(await page.locator('#currentTime').textContent(), timeFormat === 24 ? '14:05:08' : '2:05:08 pm');
        }, {timezoneId: 'UTC'});
      });
    }
  }
});
