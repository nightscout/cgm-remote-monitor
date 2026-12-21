'use strict';

const assert = require('node:assert/strict');
const {getBrowser} = require('./hooks');
const {createPageFixture, hash} = require('../fixtures/page-startup/server');

describe('missing basal profile on the dashboard', function () {
  const query = '?token=viewer-1a2b3c%2Bx';

  async function dashboard (theme, permissions, check) {
    const fixture = await createPageFixture({enable: 'basal', theme});
    const context = await getBrowser().newContext({serviceWorkers: 'block'});
    const dialogs = [];
    const errors = [];
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(7000);
      page.on('pageerror', error => errors.push(error.message));
      page.on('dialog', dialog => { dialogs.push(dialog.message()); dialog.dismiss().catch(() => {}); });
      await page.addInitScript(hash => localStorage.setItem('apisecrethash', hash), hash);
      if (permissions) {
        // A stored secret must not take precedence over scoped page permissions.
        await page.route('**/api/v1/status.json*', async route => {
          const response = await route.fetch();
          const now = Math.floor(Date.now() / 1000);
          const authorized = {sub: 'Viewer', token: 'fixture', iat: now, exp: now + 3600, permissionGroups: [permissions]};
          await route.fulfill({json: {...await response.json(), authorized}});
        });
      }
      await page.goto(fixture.origin + '/' + (permissions ? query : ''));
      await page.waitForFunction(() => document.querySelector('.currentBG')?.textContent.trim() === '123');
      const notice = page.locator('#profile-setup');
      await notice.waitFor({state: 'visible'});
      assert.match(await notice.textContent(), /No active basal profile/);
      assert.equal(new URL(page.url()).pathname, '/');
      await check(page, notice, fixture);
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      await new Promise(resolve => fixture.io.close(resolve));
    }
  }

  for (const theme of ['2014', 'immersive']) {
    it('keeps live readings visible without an editor link for a viewer in ' + theme, async function () {
      await dashboard(theme, ['*:*:read', 'api:treatments:create'], async (page, notice, fixture) => {
        for (const [width, height] of [[390, 844], [844, 390], [768, 1024], [1366, 768]]) {
          await page.setViewportSize({width, height});
          const rect = await notice.boundingBox();
          assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width + 1, JSON.stringify({width, rect}));
          assert.ok(await page.locator('.currentBG').isVisible());
        }
        fixture.io.emit('dataUpdate', {sgvs: [{mgdl: 131, mills: Date.now() + 1000, direction: 'Flat', type: 'sgv'}],
          treatments: [], profiles: [], devicestatus: []});
        await page.waitForFunction(() => document.querySelector('.currentBG').textContent.trim() === '131');
        assert.equal(await notice.count(), 1);
        assert.equal(await notice.locator('a').count(), 0);
      });
    });

    it('keeps the page token on an explicit Profile Editor visit in ' + theme, async function () {
      await dashboard(theme, ['*:*:read', 'api:profile:update'], async (page, notice) => {
        await notice.getByRole('link', {name: 'Profile Editor'}).click();
        await page.waitForURL(url => url.pathname === '/profile');
        assert.equal(new URL(page.url()).searchParams.get('token'), 'viewer-1a2b3c+x');
      });
    });

    it('offers a clean link for a stored admin secret in ' + theme, async function () {
      await dashboard(theme, null, async (page, notice) => {
        const link = notice.locator('a');
        await link.waitFor({state: 'visible'});
        assert.equal(await link.getAttribute('href'), '/profile');
      });
    });
  }
});
