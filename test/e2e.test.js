// End-to-end tests: real Chromium browsers with the extension, a real tracker, real WebRTC.
// Run: npm run test:e2e      (only the first time: npx playwright install chromium)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium } from 'playwright';
import { startTracker } from '../tracker/server.js';

const EXTENSION = path.resolve('extension');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p2pshare-e2e-'));
const browsers = [];
let tracker;

before(async () => {
  tracker = await startTracker({ port: 0, host: '127.0.0.1' });
});

after(async () => {
  for (const browser of browsers) await browser.context.close().catch(() => {});
  await tracker?.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

// Opens Chrome with the extension. The same name = the same profile (its files are kept).
async function openBrowser(name) {
  const context = await chromium.launchPersistentContext(path.join(tmp, name), {
    channel: 'chromium',
    headless: true,
    acceptDownloads: true,
    downloadsPath: path.join(tmp, `${name}-downloads`),
    args: [
      `--disable-extensions-except=${EXTENSION}`,
      `--load-extension=${EXTENSION}`,
      // The browsers run on this one computer: let them see each other's local address.
      '--disable-features=WebRtcHideLocalIpsWithMdns',
    ],
  });
  let [worker] = context.serviceWorkers();
  worker ??= await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  const page = await context.newPage();
  page.on('pageerror', (err) => console.log(`[${name}] page error:`, err.message));
  await page.goto(`chrome-extension://${extensionId}/app.html`);
  await page.locator('.pill.online, .pill.offline').waitFor({ timeout: 20_000 }); // the engine has started

  // Point the extension at our test tracker.
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.locator('textarea').fill(`ws://127.0.0.1:${tracker.port}`);
  await page.getByRole('button', { name: 'Save trackers' }).click();
  await page.locator('.pill.online').waitFor({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Files' }).click();

  const browser = { name, context, page };
  browsers.push(browser);
  return browser;
}

async function shareFile(browser, name, bytes) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, bytes);
  await browser.page.locator('input[type=file]').setInputFiles(file);
  const card = browser.page.locator('article.file[data-status="complete"]', { hasText: name });
  await card.waitFor({ timeout: 30_000 });
  return card.getAttribute('data-file-id');
}

async function startDownload(browser, fileId) {
  await browser.page.getByRole('button', { name: 'Download' }).click();
  await browser.page.getByPlaceholder('Paste a p2pshare link or file ID').fill(`p2pshare:${fileId}`);
  await browser.page.getByRole('button', { name: 'Get file' }).click();
  return browser.page.locator(`article.file[data-file-id="${fileId}"]`);
}

// Waits until Chrome's download manager has saved the file, and returns where it is.
async function waitForSavedFile(browser) {
  for (let i = 0; i < 150; i++) {
    const items = await browser.page.evaluate(() => chrome.downloads.search({}));
    const done = items.find((item) => item.state === 'complete');
    if (done) return done.filename;
    const failed = items.find((item) => item.state === 'interrupted');
    if (failed) throw new Error(`the download failed: ${failed.error}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('the download did not finish');
}

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

test('a file travels from one browser to another, directly with WebRTC', { timeout: 180_000 }, async () => {
  const alice = await openBrowser('alice');
  const bob = await openBrowser('bob');
  assert.equal(tracker.stats().peers, 2, 'both browsers are in the phone book');

  const original = crypto.randomBytes(3 * 1024 * 1024 + 12345); // 4 pieces
  const fileId = await shareFile(alice, 'holiday.mp4', original);
  assert.match(fileId, /^[0-9a-f]{64}$/);

  const card = await startDownload(bob, fileId);
  const done = bob.page.locator(`article.file[data-file-id="${fileId}"][data-status="complete"]`);
  await done.waitFor({ timeout: 90_000 });
  assert.equal(await card.getAttribute('data-sha256'), sha256(original), 'Bob checked the whole file');
  assert.equal(await card.locator('.file-name').textContent(), 'holiday.mp4');

  // Alice can see that she sent the file to someone.
  await alice.page.locator('.file-status', { hasText: 'sent to others' }).waitFor({ timeout: 15_000 });

  // Bob saves it. Chrome's download manager writes it to disk.
  await card.getByRole('button', { name: 'Save', exact: true }).click();
  const saved = await waitForSavedFile(bob);
  assert.ok(fs.readFileSync(saved).equals(original), 'the saved file is identical to the original');
});

test('a download waits until someone who has the file comes back online', { timeout: 240_000 }, async () => {
  const carol = await openBrowser('carol');
  const dave = await openBrowser('dave');
  const original = crypto.randomBytes(1_500_000);
  const fileId = await shareFile(carol, 'notes.pdf', original);

  // Carol closes her browser. Now nobody online has the file.
  await carol.context.close();

  // Dave starts the download anyway: it waits instead of failing.
  const card = await startDownload(dave, fileId);
  await card.locator('.file-status', { hasText: 'Waiting' }).waitFor({ timeout: 30_000 });

  // Carol opens her browser again. Her shared file is still there, and Dave's download finishes by itself.
  await openBrowser('carol');
  await dave.page.locator(`article.file[data-file-id="${fileId}"][data-status="complete"]`).waitFor({ timeout: 120_000 });
  assert.equal(await card.getAttribute('data-sha256'), sha256(original));
});
