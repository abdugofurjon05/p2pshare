// The engine. It runs in a hidden page (an "offscreen document") that stays open in the background:
//  - it stays connected to the tracker(s), the "phone book" that helps peers find each other
//  - it connects directly to other peers with WebRTC (net/peer-network.js)
//  - it shares your files, and downloads files from the closest, fastest peers
// The popup and the big page only show what the engine reports, and send it commands.
import { DEFAULT_TRACKERS, ICE_SERVERS, MAX_UPLOAD_PEERS } from './config.js';
import { serve, download } from './lib/swarm.js';
import { createManifest } from './lib/manifest.js';
import { createIdentity } from './lib/crypto.js';
import { myRegion, regionDistance, describeRegion, validRegion } from './lib/region.js';
import { safeFileName, fileRisk, fileKind, printable } from './lib/safety.js';
import { isHex, randomHex } from './lib/bytes.js';
import { TrackerClient } from './net/tracker-client.js';
import { PeerNetwork } from './net/peer-network.js';
import { openStorage } from './storage.js';

const bus = new BroadcastChannel('p2pshare'); // talks to the popup and the big page
const region = myRegion();
const files = new Map(); // fileId -> saved record
const live = new Map(); // fileId (or import id) -> progress information that is not saved
const downloads = new Map(); // fileId -> { controller, done }
let storage;
let identity;
let settings;
let trusted;
let blocked;
let trackers = [];

// What we offer to other peers: only complete files.
const library = {
  async get(fileId) {
    const record = files.get(fileId);
    return record?.status === 'complete' ? record : null;
  },
  readPiece: (fileId, index) => storage.pieces(files.get(fileId).dir).readPiece(index),
  sent(fileId, bytes) {
    const record = files.get(fileId);
    if (!record) return;
    record.sent = (record.sent ?? 0) + bytes;
    saveLater(record);
    changed();
  },
};

const network = new PeerNetwork({
  iceServers: ICE_SERVERS,
  maxUploads: MAX_UPLOAD_PEERS,
  onUpload: (channel) => serve(channel, library),
  onChange: () => changed(),
});

const ready = init();

async function init() {
  storage = await openStorage();
  identity = await storage.get('identity');
  if (!identity) {
    identity = await createIdentity();
    await storage.set('identity', identity);
  }
  settings = { trackers: DEFAULT_TRACKERS, ...(await storage.get('settings')) };
  trusted = (await storage.get('trusted')) ?? {};
  blocked = { files: {}, publishers: {}, ...(await storage.get('blocked')) };
  for (const record of await storage.files()) files.set(record.fileId, record);
  connectTrackers();
  // Downloads that were interrupted (for example, the browser was closed) continue by themselves.
  for (const record of files.values()) {
    if (record.status === 'downloading') startDownload(record.fileId).catch(() => {});
  }
  changed();
}

// ---------------------------------------------------------------- commands from the screen

const commands = {
  state: () => snapshot(),
  share: ({ file }) => shareFile(file),
  download: ({ fileId }) => startDownload(parseFileId(fileId)),
  remove: ({ fileId }) => removeFile(fileId),
  save: ({ fileId }) => prepareSave(fileId),
  async trust({ publisherId, name }) {
    if (!isHex(publisherId, 64)) throw new Error('that is not a publisher ID');
    trusted[publisherId] = printable(name, 40).trim() || 'Trusted publisher';
    await storage.set('trusted', trusted);
  },
  async untrust({ publisherId }) {
    delete trusted[publisherId];
    await storage.set('trusted', trusted);
  },
  async block({ kind, id }) {
    if (!['files', 'publishers'].includes(kind) || !isHex(id, 64)) throw new Error('nothing to block');
    blocked[kind][id] = Date.now();
    await storage.set('blocked', blocked);
    // We never keep or share something we blocked.
    for (const record of [...files.values()]) {
      if (record.fileId === id || record.manifest?.publisher === id) await removeFile(record.fileId);
    }
  },
  async unblock({ kind, id }) {
    delete blocked[kind]?.[id];
    await storage.set('blocked', blocked);
  },
  async settings({ trackers: list }) {
    const urls = [...new Set((Array.isArray(list) ? list : []).map((url) => String(url).trim()).filter(Boolean))];
    if (!urls.length) throw new Error('add at least one tracker address');
    for (const url of urls) {
      if (!/^wss?:\/\/\S+$/i.test(url)) throw new Error(`"${printable(url, 60)}" is not a tracker address. It must start with ws:// or wss://`);
    }
    settings.trackers = urls.slice(0, 5);
    await storage.set('settings', settings);
    connectTrackers();
  },
};

bus.addEventListener('message', async ({ data }) => {
  if (data?.kind !== 'cmd') return;
  try {
    await ready;
    if (!Object.hasOwn(commands, data.cmd)) throw new Error(`unknown command "${data.cmd}"`);
    const result = await commands[data.cmd](data.args ?? {});
    bus.postMessage({ kind: 'reply', id: data.id, ok: true, result: result ?? null });
  } catch (err) {
    bus.postMessage({ kind: 'reply', id: data.id, ok: false, error: friendlyError(err) });
  }
  changed();
});

// Accepts "p2pshare:<id>", a web address that contains the ID, or just the ID.
function parseFileId(text) {
  const match = /[0-9a-f]{64}/i.exec(String(text ?? ''));
  if (!match) throw new Error('That is not a p2pshare link. It should look like p2pshare:3fa29c… (64 characters)');
  return match[0].toLowerCase();
}

function friendlyError(err) {
  if (err?.name === 'QuotaExceededError') return 'There is not enough free disk space. Free some space, then try again.';
  return err?.message ?? String(err);
}

// ---------------------------------------------------------------- sharing

async function shareFile(file) {
  if (!(file instanceof Blob)) throw new Error('no file was chosen');
  const name = printable(file.name || 'file', 200) || 'file';
  const dir = `import-${randomHex(8)}`;
  const info = { importing: true, name, size: file.size, progress: 0, addedAt: Date.now() };
  live.set(dir, info);
  changed();
  try {
    const pieces = storage.pieces(dir);
    const { fileId, manifest, signature } = await createManifest(file, name, identity, {
      onPiece: (index, data) => pieces.putPiece(index, data),
      onProgress: (done, total) => {
        info.progress = total ? done / total : 1;
        changed();
      },
    });
    const existing = files.get(fileId);
    if (existing?.status === 'complete') {
      await storage.removeDir(dir); // we already share exactly this file
      return { fileId, existed: true };
    }
    if (existing) await removeFile(fileId); // an unfinished download of this same file: our full copy replaces it
    const record = { fileId, dir, origin: 'shared', status: 'complete', manifest, signature, addedAt: info.addedAt };
    await storage.saveFile(record);
    files.set(fileId, record);
    announce();
    return { fileId };
  } catch (err) {
    await storage.removeDir(dir);
    throw err;
  } finally {
    live.delete(dir);
    changed();
  }
}

// ---------------------------------------------------------------- downloading

async function startDownload(fileId) {
  if (Object.hasOwn(blocked.files, fileId)) throw new Error('you blocked this file');
  const existing = files.get(fileId);
  if (existing?.status === 'complete' || downloads.has(fileId)) return { already: true };
  const record = existing ?? { fileId, dir: fileId, origin: 'downloaded', addedAt: Date.now() };
  record.status = 'downloading';
  delete record.error;
  files.set(fileId, record);
  await storage.saveFile(record);

  const info = { phase: 'connecting', progress: null, peers: [], log: [], speed: 0, reason: null };
  live.set(fileId, info);
  const controller = new AbortController();
  const measureSpeed = speedMeter();
  const done = download({
    fileId,
    findPeers: () => findPeers(fileId),
    storage: storage.pieces(record.dir),
    isBlockedPublisher: (id) => Object.hasOwn(blocked.publishers, id),
    signal: controller.signal,
    rounds: Infinity, // keep trying until it works or you cancel, like other file-sharing apps
    retryDelay: (round) => Math.min(3000 * round, 60_000),
    onEvent: (event) => onDownloadEvent(record, info, measureSpeed, event),
  })
    .then(async ({ manifest, signature }) => {
      Object.assign(record, { manifest, signature, status: 'complete' });
      await storage.saveFile(record);
      announce(); // now we share it too
    })
    .catch(async (err) => {
      if (err.code === 'cancelled' || files.get(fileId) !== record) return;
      record.status = 'failed';
      record.error = friendlyError(err);
      if (err.code === 'bad-file') await storage.removeDir(record.dir); // these pieces are useless
      await storage.saveFile(record);
    })
    .finally(() => {
      downloads.delete(fileId);
      live.delete(fileId);
      changed();
    });
  downloads.set(fileId, { controller, done });
  changed();
  return { started: true };
}

function onDownloadEvent(record, info, measureSpeed, event) {
  switch (event.type) {
    case 'searching':
      info.phase = 'connecting';
      break;
    case 'found':
      Object.assign(record, { manifest: event.manifest, signature: event.signature });
      storage.saveFile(record).catch(() => {}); // now the name is known, and a restart can continue
      break;
    case 'peers':
      info.phase = 'downloading';
      info.peers = event.peers;
      info.reason = null;
      break;
    case 'progress':
      info.progress = event;
      info.speed = measureSpeed(event.bytes);
      break;
    case 'waiting':
      info.phase = 'waiting';
      info.reason = event.reason;
      info.peers = [];
      info.speed = 0;
      break;
    case 'verifying':
      info.phase = 'verifying';
      info.verify = event.total ? event.done / event.total : 1;
      break;
    case 'peer-failed':
    case 'peer-banned':
      info.log = [...info.log.slice(-4), `${event.peer}: ${event.reason}`];
      break;
  }
  changed();
}

async function removeFile(fileId) {
  const job = downloads.get(fileId);
  const record = files.get(fileId);
  files.delete(fileId);
  if (job) {
    job.controller.abort();
    await job.done;
  }
  if (record) await storage.deleteFile(record);
  announce();
}

async function prepareSave(fileId) {
  const record = files.get(fileId);
  if (record?.status !== 'complete') throw new Error('this file is not ready yet');
  const blob = await storage.pieces(record.dir).blob(record.manifest.pieces.length);
  const url = URL.createObjectURL(blob);
  setTimeout(() => URL.revokeObjectURL(url), 60 * 60_000);
  // Chrome's own download protection checks the file too, and Windows scans it with your antivirus.
  return { url, filename: `p2pshare/${safeFileName(record.manifest.name)}` };
}

function speedMeter() {
  const samples = [];
  return (bytes) => {
    const now = Date.now();
    samples.push([now, bytes]);
    while (samples.length > 2 && now - samples[0][0] > 5000) samples.shift();
    const [firstTime, firstBytes] = samples[0];
    return now > firstTime ? ((bytes - firstBytes) * 1000) / (now - firstTime) : 0;
  };
}

// The "sent to others" numbers change often, so they are saved at most every 5 seconds.
const unsaved = new Set();
let saveTimer = null;
function saveLater(record) {
  unsaved.add(record);
  saveTimer ??= setTimeout(async () => {
    saveTimer = null;
    const batch = [...unsaved];
    unsaved.clear();
    for (const item of batch) if (files.get(item.fileId) === item) await storage.saveFile(item).catch(() => {});
  }, 5000);
}

// ---------------------------------------------------------------- trackers and peers

function connectTrackers() {
  for (const tracker of trackers) tracker.stop();
  trackers = settings.trackers.map(
    (url) =>
      new TrackerClient(url, {
        region,
        sharedFiles: sharedFileIds,
        onSignal: (tracker, from, data) => network.handleSignal(tracker, from, data),
        onChange: changed,
      }),
  );
}

function sharedFileIds() {
  return [...files.values()].filter((r) => r.status === 'complete').map((r) => r.fileId).slice(0, 5000);
}

function announce() {
  for (const tracker of trackers) tracker.announce();
}

/** Asks the trackers who has the file. Closest peers (by time zone) first. */
async function findPeers(fileId) {
  for (let waited = 0; !trackers.some((t) => t.connected) && waited < 5000; waited += 250) await sleep(250);
  const online = trackers.filter((t) => t.connected);
  if (!online.length) throw new Error('not connected to a tracker (check the tracker address in Settings)');
  const ours = new Set(trackers.map((t) => t.peerId));
  const answers = await Promise.allSettled(online.map(async (tracker) => (await tracker.find(fileId)).map((p) => ({ ...p, tracker }))));
  const found = new Map();
  for (const answer of answers) {
    if (answer.status !== 'fulfilled') continue;
    for (const peer of answer.value) {
      if (isHex(peer?.peerId, 32) && !ours.has(peer.peerId) && validRegion(peer.region) && !found.has(peer.peerId)) {
        found.set(peer.peerId, peer);
      }
    }
  }
  return [...found.values()]
    .sort((a, b) => regionDistance(region, a.region) - regionDistance(region, b.region))
    .map((peer) => {
      const label = `${describeRegion(peer.region)} #${peer.peerId.slice(0, 4)}`;
      return { id: peer.peerId, label, connect: () => network.connect(peer.tracker, peer.peerId, label) };
    });
}

// ---------------------------------------------------------------- reporting to the screen

let broadcastTimer = null;
function changed() {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    if (identity) bus.postMessage({ kind: 'state', state: snapshot() });
  }, 150);
}

function publisherInfo(id) {
  if (id === identity.publisherId) return { id, label: 'You', trust: 'me' };
  if (Object.hasOwn(blocked.publishers, id)) return { id, label: 'Blocked publisher', trust: 'blocked' };
  if (Object.hasOwn(trusted, id)) return { id, label: trusted[id], trust: 'trusted' };
  return { id, label: `Unknown publisher ${id.slice(0, 6)}…`, trust: 'unknown' };
}

function snapshot() {
  const list = [];
  for (const [key, info] of live) {
    if (info.importing) {
      list.push({ key, status: 'importing', name: info.name, size: info.size, progress: info.progress, kind: fileKind(info.name), addedAt: info.addedAt });
    }
  }
  for (const record of files.values()) {
    const info = live.get(record.fileId);
    const name = record.manifest ? safeFileName(record.manifest.name) : null;
    const progress = info?.progress;
    list.push({
      key: record.fileId,
      fileId: record.fileId,
      origin: record.origin,
      status: record.status,
      phase: info?.phase ?? null,
      reason: info?.reason ?? null,
      name,
      size: record.manifest?.size ?? null,
      kind: name ? fileKind(name) : 'other',
      risk: name ? fileRisk(name) : null,
      publisher: record.manifest ? publisherInfo(record.manifest.publisher) : null,
      sha256: record.status === 'complete' ? record.manifest.fileHash : null,
      progress: record.status === 'complete' ? 1 : progress ? progress.bytes / Math.max(progress.size, 1) : 0,
      verify: info?.verify ?? 0,
      speed: info?.speed ?? 0,
      peers: info?.peers ?? [],
      log: info?.log ?? [],
      sent: record.sent ?? 0,
      error: record.error ?? null,
      addedAt: record.addedAt,
    });
  }
  list.sort((a, b) => b.addedAt - a.addedAt);
  return {
    online: trackers.some((t) => t.connected),
    trackers: trackers.map((t) => ({ url: t.url, connected: t.connected })),
    me: { publisherId: identity.publisherId, region: describeRegion(region) },
    uploads: network.uploads,
    trusted: Object.entries(trusted).map(([id, name]) => ({ id, name })),
    blocked: Object.entries(blocked).flatMap(([kind, ids]) => Object.keys(ids).map((id) => ({ kind, id }))),
    files: list,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
