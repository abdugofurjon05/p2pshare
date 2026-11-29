// The background service worker. Chrome stops it when it is idle, so it cannot keep connections open.
// Its only job: start the "engine", a hidden page (offscreen document) that stays open and keeps the
// peer-to-peer connections, so your files are shared even when the popup is closed.
const ENGINE = 'engine.html';
let creating = null;

async function ensureEngine() {
  const open = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(ENGINE)],
  });
  if (open.length) return;
  creating ??= chrome.offscreen
    .createDocument({
      url: ENGINE,
      reasons: ['WEB_RTC'],
      justification: 'Keeps peer-to-peer connections open so you can share and download files.',
    })
    .finally(() => (creating = null));
  await creating;
}

chrome.runtime.onInstalled.addListener(() => ensureEngine());
chrome.runtime.onStartup.addListener(() => ensureEngine());

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.to !== 'background' || message.cmd !== 'ensure-engine') return false;
  ensureEngine().then(
    () => sendResponse({ ok: true }),
    (err) => sendResponse({ ok: false, error: err.message }),
  );
  return true; // we answer later
});
