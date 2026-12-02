// Headless, synthetic app state only. No service, screen capture, permission,
// private route, invitation or office desktop is accessed by this test.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

const output = path.resolve('desktop/out/ui-verification'); await mkdir(output, { recursive: true });
const root = path.resolve('gui/dist-desktop');
const server = http.createServer(async (request, response) => {
  if (request.url === '/favicon.ico') { response.writeHead(204).end(); return; }
  try {
    const file = path.resolve(root, '.' + new URL(request.url, 'http://localhost').pathname);
    if (!file.startsWith(root + path.sep)) throw Error('Invalid fixture path');
    const bytes = await readFile(file);
    response.setHeader('Content-Type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' })[path.extname(file)] || 'application/octet-stream');
    response.end(bytes);
  } catch { response.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true, channel: 'chromium', args: ['--disable-gpu'] });
const results = [];
try {
  for (const viewport of [{ width: 620, height: 740 }, { width: 320, height: 700 }, { width: 310, height: 370 }]) {
    for (const direction of ['ltr', 'rtl']) {
      const page = await browser.newPage({ viewport }); const errors = [];
      page.setDefaultTimeout(5000);
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      await page.addInitScript(() => {
        let state = { phase: 'ready', features: { keyboard: true }, permissions: { screen: true, control: true },
          route: { connected: true, ready: true, conflict: false }, startup: { available: true, requested: false, enabled: false, requiresApproval: false, error: null }, error: null, invitation: null, canStop: false };
        let change = () => {};
        window.dskcpyHost = {
          snapshot: async () => state, onChange: callback => { change = callback; return () => {}; },
          start: async videoProfile => { window.__requestedVideoProfile = videoProfile;
            state = { ...state, phase: 'inviting', canStop: true,
            invitation: { joinUrl: 'https://example.invalid/join/synthetic#connect=synthetic-test-only', expiresAt: Date.now() + 300000 } }; change(state); return state; },
          stop: async () => { state = { ...state, phase: 'ready', canStop: false, invitation: null }; change(state); return state; },
          copyInvitation: async () => true, refresh: async () => state,
          setOpenAtLogin: async enabled => { state = { ...state, startup: { ...state.startup, requested: enabled, enabled } }; change(state); return state.startup; },
        };
      });
      await page.goto(origin + '/desktop/index.html');
      await page.locator('html').evaluate((html, dir) => html.dir = dir, direction);
      await page.getByRole('button', { name: 'Start sharing', exact: true }).waitFor();
      // Native keyboard path, with a named focused primary action.
      await page.keyboard.press('Tab');
      assert.equal(await page.locator(':focus').innerText(), 'Start sharing');
      await page.keyboard.press('Enter');
      await page.getByRole('img', { name: /Scan with/ }).waitFor();
      assert.equal(await page.evaluate(() => window.__requestedVideoProfile), 'balanced');
      assert.equal(await page.getByRole('combobox', { name: 'Video quality' }).count(), 0);
      await page.getByRole('button', { name: 'Copy private link', exact: true }).click();
      assert.match(await page.getByRole('status').innerText(), /copied/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
      const unnamed = await page.getByRole('button').evaluateAll(buttons => buttons.filter(button => !(button.textContent?.trim() || button.getAttribute('aria-label'))).length);
      assert.equal(unnamed, 0); assert.deepEqual(errors, []);
      await page.screenshot({ path: path.join(output, `invitation-${viewport.width}-${direction}.png`), fullPage: true });
      await page.getByRole('button', { name: 'Cancel invitation', exact: true }).click();
      await page.getByRole('button', { name: 'Start sharing', exact: true }).waitFor();
      const quality = page.getByRole('combobox', { name: 'Video quality' });
      for (const profile of ['clarity', 'motion', 'uhd', 'uhd-motion']) {
        await quality.selectOption(profile);
        await page.getByRole('button', { name: 'Start sharing', exact: true }).click();
        await page.getByRole('img', { name: /Scan with/ }).waitFor();
        assert.equal(await page.evaluate(() => window.__requestedVideoProfile), profile);
        await page.getByRole('button', { name: 'Cancel invitation', exact: true }).click();
      }
      await page.getByText('Startup', { exact: true }).click();
      const startup = page.getByRole('checkbox', { name: 'Open dskcpy when I sign in', exact: true });
      await startup.check(); assert.equal(await startup.isChecked(), true);
      await startup.uncheck(); assert.equal(await startup.isChecked(), false);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
      await page.screenshot({ path: path.join(output, `startup-${viewport.width}-${direction}.png`), fullPage: true });
      results.push({ viewport, direction, keyboardStart: true, videoQualityChoice: true, copy: true, cancel: true, syntheticStartupToggle: true, horizontalOverflow: false, pageErrors: 0 });
      await page.close();
    }
  }
  const cancelPage = await browser.newPage({ viewport: { width: 620, height: 740 } });
  await cancelPage.addInitScript(() => {
    let state = { phase: 'ready', features: { keyboard: true }, permissions: { screen: true, control: true }, route: { connected: true, ready: true }, invitation: null, error: null, canStop: false };
    let change = () => {}, release;
    window.dskcpyHost = { snapshot: async () => state, onChange: callback => { change = callback; return () => {}; },
      start: () => { state = { ...state, phase: 'preparing', canStop: true }; change(state); return new Promise(resolve => { release = resolve; }); },
      stop: async () => { state = { ...state, phase: 'ready', canStop: false }; change(state); release?.(state); return state; } };
  });
  await cancelPage.goto(origin + '/desktop/index.html');
  await cancelPage.getByRole('button', { name: 'Start sharing', exact: true }).click();
  const cancel = cancelPage.getByRole('button', { name: 'Cancel invitation', exact: true });
  assert.equal(await cancel.isEnabled(), true, 'Cancel must remain available while Start sharing is pending');
  await cancelPage.screenshot({ path: path.join(output, 'pending-start-cancel.png'), fullPage: true });
  await cancel.click();
  await cancelPage.getByRole('button', { name: 'Start sharing', exact: true }).waitFor();
  assert.equal(await cancelPage.getByRole('button', { name: 'Start sharing', exact: true }).isEnabled(), true);
  results.push({ deferredStartCancellation: true, returnedToReady: true, realService: false }); await cancelPage.close();
  await writeFile(path.join(output, 'results.json'), JSON.stringify({ synthetic: true, realPermissions: false, realMedia: false, results }, null, 2));
  console.log(`${results.length} headless beginner-flow scenarios pass, including deferred-start cancellation.`);
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
