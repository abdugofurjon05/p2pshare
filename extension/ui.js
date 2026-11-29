// The screen of the extension. The small popup and the big "expanded" page use this same code.
// Everything shown here comes from the engine (engine.js). Text that came from other peers, like
// file names, is always inserted as plain text and never as HTML, so it can never run code here.
const view = document.documentElement.dataset.view; // "popup" or "full"
const bus = new BroadcastChannel('p2pshare');
const waiting = new Map();
const cards = new Map();
const ui = {};
let state = null;
let tab = 'files';
let panel = view === 'full' && location.hash === '#share' ? 'share' : null;
let trackersEdited = false; // true while the user is changing the tracker list
let listsKey = '';

const ICONS = { video: '🎬', audio: '🎵', image: '🖼️', document: '📄', archive: '📦', program: '⚙️', other: '📁' };

// ---------------------------------------------------------------- talking to the engine

bus.addEventListener('message', ({ data }) => {
  if (data?.kind === 'state') {
    state = data.state;
    render();
  } else if (data?.kind === 'reply' && waiting.has(data.id)) {
    const { resolve, reject } = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.ok) resolve(data.result);
    else reject(new Error(data.error));
  }
});

function call(cmd, args = {}, timeout = 15_000) {
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error('The engine did not answer. Close this window and open it again.'));
    }, timeout);
    waiting.set(id, {
      resolve: (value) => (clearTimeout(timer), resolve(value)),
      reject: (err) => (clearTimeout(timer), reject(err)),
    });
    bus.postMessage({ kind: 'cmd', id, cmd, args });
  });
}

async function act(cmd, args, successMessage) {
  try {
    const result = await call(cmd, args);
    if (successMessage) toast(successMessage);
    return result;
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---------------------------------------------------------------- building the page

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

function buildLayout() {
  ui.status = el('span', { class: 'pill' }, 'Starting…');
  const header = el(
    'header',
    { class: 'topbar' },
    el('div', { class: 'brand' }, el('img', { src: 'icons/icon48.png', alt: '' }), el('span', { text: 'p2pshare' })),
    ui.status,
    view === 'popup'
      ? el('button', { class: 'icon-button', title: 'Open in a big window', 'aria-label': 'Expand view', onclick: () => openFullView('') }, '⤢')
      : null,
  );

  ui.accountId = el('code', { class: 'account-id' }, '…');
  ui.accountRegion = el('div', { class: 'muted small' });
  const account = el(
    'section',
    { class: 'account' },
    el('div', { class: 'muted small', text: 'Your publisher ID' }),
    el('div', { class: 'account-row' }, ui.accountId, el('button', { class: 'link-button', onclick: () => copy(state?.me.publisherId, 'Publisher ID copied') }, 'Copy')),
    ui.accountRegion,
  );

  ui.fileInput = el('input', {
    type: 'file',
    multiple: true,
    hidden: true,
    onchange: () => {
      const chosen = [...ui.fileInput.files];
      ui.fileInput.value = '';
      shareFiles(chosen);
    },
  });
  const actions = el(
    'div',
    { class: 'actions' },
    el('button', { class: 'primary big', onclick: onShareClick }, '⬆  Share a file'),
    el('button', { class: 'secondary big', onclick: () => togglePanel('get') }, '⬇  Download'),
  );

  ui.getInput = el('input', { type: 'text', placeholder: 'Paste a p2pshare link or file ID', spellcheck: 'false', autocomplete: 'off' });
  ui.getPanel = el(
    'form',
    { class: 'panel', onsubmit: (event) => (event.preventDefault(), startDownload()) },
    ui.getInput,
    el('button', { class: 'primary', type: 'submit' }, 'Get file'),
  );

  ui.sharePanel = el(
    'div',
    { class: 'panel dropzone' },
    el('div', { class: 'dropzone-title', text: 'Drop files anywhere on this page' }),
    el('button', { class: 'secondary', onclick: () => ui.fileInput.click() }, 'or choose files'),
    el('div', { class: 'muted small', text: 'Files are copied into this browser and signed with your publisher ID. People with the link download them directly from you.' }),
  );

  ui.tabFiles = el('button', { class: 'tab', onclick: () => switchTab('files') }, 'Files');
  ui.tabSettings = el('button', { class: 'tab', onclick: () => switchTab('settings') }, 'Settings');
  ui.fileList = el('div', { class: 'file-list' });
  ui.settings = buildSettings();
  ui.toast = el('div', { class: 'toast', role: 'status', hidden: true });

  document.getElementById('app').replaceChildren(
    header,
    el('div', { class: 'content' }, account, actions, ui.getPanel, ui.sharePanel, el('nav', { class: 'tabs' }, ui.tabFiles, ui.tabSettings), ui.fileList, ui.settings),
    ui.toast,
    ui.fileInput,
  );
  showPanels();
  switchTab(tab);
}

function buildSettings() {
  ui.trackerInput = el('textarea', { rows: 3, spellcheck: 'false', 'aria-label': 'Tracker addresses', oninput: () => (trackersEdited = true) });
  ui.trackerStatus = el('ul', { class: 'plain-list' });
  ui.trustedList = el('ul', { class: 'plain-list' });
  ui.blockedList = el('ul', { class: 'plain-list' });
  ui.fullId = el('code', { class: 'wrap' });
  ui.storage = el('p', { class: 'muted small' });
  ui.notifyBox = el('input', { type: 'checkbox', onchange: () => act('preferences', { notify: ui.notifyBox.checked }) });
  return el(
    'section',
    { class: 'settings' },
    el('h3', { text: 'Trackers' }),
    el('p', { class: 'muted small', text: 'A tracker is a small "phone book" server that helps peers find each other. Your files never go through it. One address per line.' }),
    ui.trackerInput,
    el('button', { class: 'secondary', onclick: saveTrackers }, 'Save trackers'),
    ui.trackerStatus,
    el('h3', { text: 'Notifications' }),
    el('label', { class: 'check' }, ui.notifyBox, 'Tell me when a download is finished'),
    el('h3', { text: 'Trusted publishers' }),
    ui.trustedList,
    el('h3', { text: 'Blocked' }),
    ui.blockedList,
    el('h3', { text: 'Your publisher ID' }),
    el('p', { class: 'muted small', text: 'Everything you share is signed with this ID. Give it to friends, so they can mark you as trusted.' }),
    ui.fullId,
    el('h3', { text: 'Storage' }),
    ui.storage,
    el('h3', { text: 'Privacy' }),
    el('p', {
      class: 'muted small',
      text: 'Like in every peer-to-peer app, peers you connect with see your IP address. The tracker sees which files you share and your time zone (used to find peers close to you). Your private key never leaves this browser.',
    }),
  );
}

// ---------------------------------------------------------------- showing the state

function render() {
  if (!ui.status) buildLayout();
  if (!state) return;
  ui.status.className = `pill ${state.online ? 'online' : 'offline'}`;
  ui.status.textContent = state.online ? (state.uploads ? `Online · ${state.uploads} downloading from you` : 'Online') : 'Offline';
  ui.status.title = state.online ? 'Connected to the tracker' : 'Cannot reach the tracker. Check the address in Settings.';
  ui.accountId.textContent = shortId(state.me.publisherId);
  ui.accountRegion.textContent = `Your area: ${state.me.region} (from your time zone)`;
  ui.fullId.textContent = state.me.publisherId;
  // Show the saved list, but never overwrite what the user is typing.
  if (!trackersEdited) ui.trackerInput.value = state.trackers.map((t) => t.url).join('\n');
  ui.notifyBox.checked = state.notify;
  renderFiles();
  renderSettingsLists();
  if (tab === 'settings') updateStorage();
}

function renderFiles() {
  const order = [];
  for (const file of state.files) {
    let card = cards.get(file.key);
    if (!card) cards.set(file.key, (card = createCard()));
    card.update(file);
    order.push(card.el);
  }
  for (const [key, card] of cards) if (!state.files.some((f) => f.key === key)) cards.delete(key);
  if (!order.length) order.push(el('div', { class: 'empty' }, el('div', { class: 'empty-icon', text: '🌍' }), 'No files yet. Share a file, or paste a link to download one.'));
  // Only move cards when the order really changed, so a click on a button is never lost.
  const current = [...ui.fileList.children];
  if (current.length !== order.length || current.some((node, i) => node !== order[i])) ui.fileList.replaceChildren(...order);
}

function createCard() {
  const parts = {
    icon: el('div', { class: 'file-icon' }),
    name: el('div', { class: 'file-name' }),
    meta: el('div', { class: 'file-meta' }),
    status: el('div', { class: 'file-status' }),
    bar: el('div', { class: 'bar' }),
    peers: el('div', { class: 'file-peers muted small' }),
    warning: el('div', { class: 'warning' }),
    actions: el('div', { class: 'file-actions' }),
  };
  parts.progress = el('div', { class: 'progress' }, parts.bar);
  const card = {
    el: el('article', { class: 'card file' }, parts.icon, el('div', { class: 'file-main' }, parts.name, parts.meta, parts.status, parts.progress, parts.peers, parts.warning, parts.actions)),
    mode: 'normal',
    actionsKey: '',
  };
  card.update = (file) => updateCard(card, parts, file);
  return card;
}

function updateCard(card, parts, file) {
  card.el.dataset.fileId = file.fileId ?? '';
  card.el.dataset.status = file.status;
  card.el.dataset.sha256 = file.sha256 ?? '';
  parts.icon.textContent = ICONS[file.kind] ?? ICONS.other;
  parts.name.textContent = file.name ?? 'Looking for this file…';
  parts.name.title = file.name ?? file.fileId;
  parts.meta.replaceChildren(
    ...[
      file.size !== null && file.size !== undefined ? el('span', { text: formatBytes(file.size) }) : null,
      file.publisher ? el('span', { class: `badge ${file.publisher.trust}`, text: file.publisher.trust === 'trusted' ? `✓ ${file.publisher.label}` : file.publisher.label }) : null,
    ].filter(Boolean),
  );
  parts.status.className = `file-status ${file.status}`;
  parts.status.textContent = statusText(file);
  parts.progress.hidden = !['importing', 'downloading', 'paused'].includes(file.status);
  parts.bar.style.width = `${Math.round((file.phase === 'verifying' ? file.verify : file.progress ?? 0) * 100)}%`;
  parts.peers.textContent = peersText(file);
  parts.peers.hidden = !parts.peers.textContent;
  const warn = file.status === 'complete' && file.risk && file.risk.level !== 'low';
  parts.warning.hidden = !warn;
  if (warn) {
    parts.warning.className = `warning ${file.risk.level}`;
    parts.warning.textContent = `⚠ ${file.risk.reasons.join(' ')}`;
  }
  // Only rebuild the buttons when they change, so a click is never lost.
  const key = `${file.status}|${card.mode}|${file.publisher?.trust ?? ''}|${file.sharing}`;
  if (key !== card.actionsKey) {
    card.actionsKey = key;
    parts.actions.replaceChildren(...actionButtons(card, file));
  }
}

function statusText(file) {
  if (file.status === 'importing') return `Preparing… ${Math.round(file.progress * 100)}%`;
  if (file.status === 'failed') return `✖ ${file.error}`;
  if (file.status === 'paused') return `Paused · ${Math.round(file.progress * 100)}%`;
  if (file.status === 'complete') {
    const sent = file.sent > 0 ? ` · ${formatBytes(file.sent)} sent to others` : '';
    if (!file.sharing) return `✓ Ready · sharing is off${sent}`;
    return (file.origin === 'shared' ? '✓ Shared · others can download it from you' : '✓ Downloaded and checked · you share it too') + sent;
  }
  if (file.phase === 'verifying') return 'Checking the whole file…';
  if (file.phase === 'waiting') return 'Waiting for someone who has this file to come online…';
  if (!file.name || file.phase === 'connecting') return 'Looking for peers who have it…';
  return `${Math.round(file.progress * 100)}% · ${formatBytes(file.speed)}/s`;
}

function peersText(file) {
  if (file.status !== 'downloading') return '';
  if (file.phase === 'waiting' && file.reason) {
    return `${file.reason[0].toUpperCase()}${file.reason.slice(1)}. It keeps trying by itself, even after Chrome restarts.`;
  }
  if (file.peers.length) {
    const [closest] = file.peers;
    const partial = file.peers.filter((peer) => peer.partial).length;
    const helpers = partial ? ` (${partial} still downloading too)` : '';
    return `From ${file.peers.length} peer${file.peers.length > 1 ? 's' : ''}${helpers} · closest: ${closest.label} (${closest.rtt} ms)`;
  }
  return file.log.at(-1) ?? '';
}

function actionButtons(card, file) {
  const button = (label, onclick, cls = 'small-button') => el('button', { class: cls, onclick }, label);
  const backToNormal = () => {
    card.mode = 'normal';
    render();
  };

  if (card.mode === 'confirm-save') {
    return [
      el('div', { class: 'confirm' }, el('strong', { text: 'This kind of file can harm your computer. ' }), 'Save it only if you trust the publisher.'),
      button('Save anyway', () => (backToNormal(), save(file, true)), 'small-button danger'),
      button('Cancel', backToNormal),
    ];
  }
  if (card.mode === 'trust') {
    const input = el('input', { type: 'text', placeholder: 'Their name', maxlength: '40', class: 'small-input' });
    setTimeout(() => input.focus());
    return [
      el(
        'form',
        { class: 'inline-form', onsubmit: (event) => (event.preventDefault(), backToNormal(), act('trust', { publisherId: file.publisher.id, name: input.value }, 'Publisher trusted')) },
        input,
        el('button', { class: 'small-button primary', type: 'submit' }, 'Trust'),
        button('Cancel', backToNormal),
      ),
    ];
  }
  switch (file.status) {
    case 'downloading':
      return [button('Pause', () => act('pause', { fileId: file.fileId })), button('Cancel', () => act('remove', { fileId: file.fileId }))];
    case 'paused':
      return [button('Resume', () => act('download', { fileId: file.fileId }), 'small-button primary'), button('Remove', () => act('remove', { fileId: file.fileId }))];
    case 'failed':
      return [button('Try again', () => act('download', { fileId: file.fileId }), 'small-button primary'), button('Remove', () => act('remove', { fileId: file.fileId }))];
    case 'complete': {
      if (card.mode === 'more') {
        const more = [
          file.sharing
            ? button('Stop sharing', () => act('sharing', { fileId: file.fileId, sharing: false }, 'Sharing is off for this file. You still keep it.'))
            : button('Share again', () => act('sharing', { fileId: file.fileId, sharing: true }, 'Sharing is on again')),
        ];
        if (file.publisher?.trust === 'unknown') {
          more.push(button('Trust publisher', () => ((card.mode = 'trust'), render())));
          more.push(button('Block publisher', () => act('block', { kind: 'publishers', id: file.publisher.id }, 'Publisher blocked'), 'small-button danger-text'));
        }
        more.push(button('Remove', () => act('remove', { fileId: file.fileId }), 'small-button danger-text'));
        more.push(button('Back', backToNormal));
        return more;
      }
      const list = [];
      if (file.media) list.push(button(file.media.startsWith('image/') ? 'View' : '▶ Play', () => openViewer(file), 'small-button primary'));
      list.push(
        button('Save', () => save(file), file.media ? 'small-button' : 'small-button primary'),
        button('Copy link', () => copy(`p2pshare:${file.fileId}`, 'Link copied. Send it to anyone!')),
      );
      if (file.origin === 'downloaded') {
        list.push(el('a', { class: 'small-button', href: `https://www.virustotal.com/gui/file/${file.sha256}`, target: '_blank', rel: 'noopener noreferrer', title: 'Look up this exact file on VirusTotal' }, 'VirusTotal'));
      }
      list.push(button('More…', () => ((card.mode = 'more'), render())));
      return list;
    }
    default:
      return [];
  }
}

function renderSettingsLists() {
  const key = JSON.stringify([state.trackers, state.trusted, state.blocked]);
  if (key === listsKey) return; // nothing changed: keep the buttons as they are
  listsKey = key;
  ui.trackerStatus.replaceChildren(
    ...state.trackers.map((t) => el('li', {}, el('span', { class: `dot ${t.connected ? 'on' : ''}` }), `${t.url} · ${t.connected ? 'connected' : 'not connected'}`)),
  );
  ui.trustedList.replaceChildren(
    ...(state.trusted.length
      ? state.trusted.map((t) => el('li', {}, el('span', { text: t.name }), el('code', { text: shortId(t.id) }), el('button', { class: 'link-button', onclick: () => act('untrust', { publisherId: t.id }) }, 'Remove')))
      : [el('li', { class: 'muted small', text: 'Nobody yet. Use "Trust publisher" on a downloaded file.' })]),
  );
  ui.blockedList.replaceChildren(
    ...(state.blocked.length
      ? state.blocked.map((b) => el('li', {}, el('span', { text: b.kind === 'files' ? 'File' : 'Publisher' }), el('code', { text: shortId(b.id) }), el('button', { class: 'link-button', onclick: () => act('unblock', b) }, 'Unblock')))
      : [el('li', { class: 'muted small', text: 'Nothing blocked.' })]),
  );
}

// ---------------------------------------------------------------- actions

function onShareClick() {
  if (view === 'popup') return openFullView('#share'); // choosing files works best in a full tab
  panel = 'share';
  showPanels();
  ui.fileInput.click();
}

async function shareFiles(list) {
  if (!list.length) return;
  panel = null;
  showPanels();
  switchTab('files');
  let shared = 0;
  for (const file of list) {
    try {
      const result = await call('share', { file }, 24 * 60 * 60_000);
      if (!result.existed) shared++;
    } catch (err) {
      toast(`${file.name}: ${err.message}`, 'error');
      return;
    }
  }
  if (shared === 0) toast(list.length === 1 ? 'You already share this file.' : 'You already share these files.');
  else toast(`Shared ${shared === 1 ? 'the file' : `${shared} files`}! Use "Copy link" and send the link to anyone.`);
}

// On the big page, you can drop files anywhere to share them.
function enableDropAnywhere() {
  const hasFiles = (event) => [...(event.dataTransfer?.types ?? [])].includes('Files');
  let depth = 0;
  document.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    depth++;
    document.body.classList.add('dragging');
  });
  document.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) document.body.classList.remove('dragging');
  });
  document.addEventListener('dragover', (event) => hasFiles(event) && event.preventDefault());
  document.addEventListener('drop', (event) => {
    event.preventDefault();
    depth = 0;
    document.body.classList.remove('dragging');
    shareFiles([...(event.dataTransfer?.files ?? [])]);
  });
}

let storageCheckedAt = 0;
async function updateStorage() {
  if (Date.now() - storageCheckedAt < 3000) return;
  storageCheckedAt = Date.now();
  try {
    const { usage } = await navigator.storage.estimate();
    ui.storage.textContent = `p2pshare uses ${formatBytes(usage ?? 0)} on this computer. Your files are kept inside Chrome so others can download them from you. Remove files you no longer need to free space.`;
  } catch {
    ui.storage.textContent = '';
  }
}

async function startDownload() {
  const text = ui.getInput.value.trim();
  if (!text) return;
  const result = await act('download', { fileId: text });
  if (!result) return;
  ui.getInput.value = '';
  panel = null;
  showPanels();
  switchTab('files');
  toast(result.already ? 'You already have this file.' : 'Looking for peers who have this file…');
}

// Plays a video or song, or shows a picture, in a sandboxed frame (viewer.html): the file cannot reach
// the extension, your keys or your other files, even if it was made to attack the browser.
async function openViewer(file) {
  let media;
  try {
    media = await call('media', { fileId: file.fileId }, 60_000);
  } catch (err) {
    return toast(err.message, 'error');
  }
  const frame = el('iframe', { class: 'viewer-frame', src: 'viewer.html', title: file.name, allow: 'autoplay; fullscreen' });
  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (event) => event.key === 'Escape' && close();
  const overlay = el(
    'div',
    { class: 'viewer', role: 'dialog', 'aria-label': file.name },
    el('div', { class: 'viewer-bar' }, el('span', { class: 'viewer-title', text: file.name }), el('button', { class: 'viewer-close', 'aria-label': 'Close', onclick: close }, '✕')),
    frame,
    el('div', { class: 'viewer-note', text: '🔒 Played in a sandbox: this file cannot reach your data or the extension.' }),
  );
  // The sandbox has its own private origin, so the file is handed over as a message.
  frame.addEventListener('load', () => frame.contentWindow.postMessage({ kind: 'show', blob: media.blob, type: media.type }, '*'), { once: true });
  document.addEventListener('keydown', onKey);
  document.body.append(overlay);
}

async function save(file, confirmed = false) {
  if (file.risk?.level === 'high' && !confirmed) {
    const card = cards.get(file.key);
    card.mode = 'confirm-save';
    return render();
  }
  try {
    const { url, filename } = await call('save', { fileId: file.fileId });
    await chrome.downloads.download({ url, filename, conflictAction: 'uniquify' });
    toast('Saved to your Downloads folder. Chrome and your antivirus check it too.');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function saveTrackers() {
  const list = ui.trackerInput.value.split(/\s+/).filter(Boolean);
  const done = await act('settings', { trackers: list }, 'Trackers saved');
  if (done !== undefined) trackersEdited = false;
}

function togglePanel(name) {
  panel = panel === name ? null : name;
  showPanels();
  if (panel === 'get') ui.getInput.focus();
}

function showPanels() {
  ui.getPanel.hidden = panel !== 'get';
  ui.sharePanel.hidden = panel !== 'share';
}

function switchTab(name) {
  tab = name;
  ui.fileList.hidden = tab !== 'files';
  ui.settings.hidden = tab !== 'settings';
  ui.tabFiles.classList.toggle('active', tab === 'files');
  ui.tabSettings.classList.toggle('active', tab === 'settings');
  if (tab === 'settings') {
    storageCheckedAt = 0;
    updateStorage();
  }
}

function openFullView(hash) {
  chrome.tabs.create({ url: chrome.runtime.getURL(`app.html${hash}`) });
  if (view === 'popup') window.close();
}

function copy(text, message) {
  if (!text) return;
  navigator.clipboard.writeText(text).then(
    () => toast(message),
    () => toast('Could not copy. Select the text and copy it by hand.', 'error'),
  );
}

let toastTimer;
function toast(text, kind = 'info') {
  ui.toast.textContent = text;
  ui.toast.className = `toast ${kind}`;
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (ui.toast.hidden = true), kind === 'error' ? 6000 : 3500);
}

const shortId = (id) => (id ? `${id.slice(0, 6)}…${id.slice(-4)}` : '…');

function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

// ---------------------------------------------------------------- start

async function start() {
  render();
  try {
    await chrome.runtime.sendMessage({ to: 'background', cmd: 'ensure-engine' });
  } catch {
    // the engine may already be running
  }
  for (let attempt = 0; attempt < 30 && !state; attempt++) {
    try {
      state = await call('state', {}, 1000);
      render();
    } catch {
      // the engine is still starting
    }
  }
  if (!state) toast('The engine did not start. Try reloading the extension.', 'error');
}

if (view === 'full') enableDropAnywhere();
start();
