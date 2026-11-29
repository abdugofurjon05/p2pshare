// The background service worker. Chrome stops it when it is idle, so it cannot keep connections open.
// Its jobs:
//  - start the "engine", a hidden page (offscreen document) that keeps the peer-to-peer connections
//  - show the number of running downloads on the toolbar icon, and notifications
//  - the right-click menu "Download with p2pshare" on web pages
import { findFileId } from './lib/links.js';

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

// Sends a command to the engine and waits for its answer. The engine may still be starting,
// so the command is sent again every second (at most 10 times).
function askEngine(cmd, args) {
  return new Promise((resolve, reject) => {
    const bus = new BroadcastChannel('p2pshare');
    const id = crypto.randomUUID();
    let tries = 0;
    const finish = (callback, value) => {
      clearInterval(timer);
      bus.close();
      callback(value);
    };
    bus.onmessage = ({ data }) => {
      if (data?.kind !== 'reply' || data.id !== id) return;
      if (data.ok) finish(resolve, data.result);
      else finish(reject, new Error(data.error));
    };
    const send = () => {
      if (++tries > 10) return finish(reject, new Error('the p2pshare engine did not answer'));
      bus.postMessage({ kind: 'cmd', id, cmd, args });
    };
    const timer = setInterval(send, 1000);
    send();
  });
}

function notify(title, message) {
  chrome.notifications.create({ type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title, message });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureEngine();
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'download', title: 'Download with p2pshare', contexts: ['selection', 'link'] });
  });
});
chrome.runtime.onStartup.addListener(() => ensureEngine());

// Right-click on a p2pshare link (or selected text that contains one) -> "Download with p2pshare".
chrome.contextMenus.onClicked.addListener(async (info) => {
  if (info.menuItemId !== 'download') return;
  const fileId = findFileId(info.linkUrl) ?? findFileId(info.selectionText);
  if (!fileId) return notify('p2pshare', 'There is no p2pshare link there. A link looks like p2pshare:3fa29c…');
  try {
    await ensureEngine();
    const result = await askEngine('download', { fileId });
    notify('p2pshare', result?.already ? 'You already have this file.' : 'Looking for this file. Click the p2pshare icon to see the download.');
  } catch (err) {
    notify('p2pshare', err.message);
  }
});

chrome.notifications.onClicked.addListener((id) => {
  chrome.notifications.clear(id);
  chrome.tabs.create({ url: chrome.runtime.getURL('app.html') });
});

// Messages from the popup, the big page and the engine (only this extension can send them).
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.to !== 'background') return false;
  if (message.cmd === 'ensure-engine') {
    ensureEngine().then(
      () => sendResponse({ ok: true }),
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true; // we answer later
  }
  if (message.cmd === 'badge') {
    const count = Number(message.count) || 0;
    chrome.action.setBadgeBackgroundColor({ color: '#4f46e5' });
    chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
  } else if (message.cmd === 'notify') {
    notify(String(message.title ?? 'p2pshare'), String(message.text ?? ''));
  }
  return false;
});
