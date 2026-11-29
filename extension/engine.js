// The engine. It runs in a hidden page (an "offscreen document") that stays open in the background:
//  - it stays connected to the tracker(s), the "phone book" that helps peers find each other
//  - it connects directly to other peers with WebRTC (works across the world, always encrypted)
//  - it shares your files with others, and downloads files from the closest, fastest peers
// The popup and the big page only show what the engine reports, and send it commands.
import { Channel } from './lib/channel.js';
import { serve, download } from './lib/swarm.js';
import { createManifest } from './lib/manifest.js';
import { createIdentity } from './lib/crypto.js';
import { myRegion, regionDistance, describeRegion, validRegion } from './lib/region.js';
import { safeFileName, fileRisk, fileKind, printable } from './lib/safety.js';
import { isHex, randomHex } from './lib/bytes.js';
import { openStorage } from './storage.js';

const DEFAULT_TRACKERS = ['ws://localhost:8080'];
// STUN servers tell a browser its public internet address, so peers behind home routers can connect.
const ICE_SERVERS = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
const MAX_UPLOAD_PEERS = 16;

const bus = new BroadcastChannel('p2pshare'); // talks to the popup and the big page
const region = myRegion();
const peerId = randomHex(16); // new every time the engine starts, and NOT linked to your publisher ID

let storage;
let identity;
let settings;
let trusted;
let blocked;
let trackers = [];
const files = new Map(); // fileId -> saved record
const live = new Map(); // fileId (or import id) -> progress information that is not saved
const downloads = new Map(); // fileId -> { controller, done }
const uploads = new Set(); // channels of peers that are downloading from us
let pendingOffers = 0;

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
    bus.postMessage({ kind: 'reply', id: data.id, ok: false, error: err.message });
  }
  changed();
});

// Accepts "p2pshare:<id>", a web address that contains the ID, or just the ID.
function parseFileId(text) {
  const match = /[0-9a-f]{64}/i.exec(String(text ?? ''));
  if (!match) throw new Error('That is not a p2pshare link. It should look like p2pshare:3fa29c… (64 characters)');
  return match[0].toLowerCase();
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
    if (files.get(fileId)?.status === 'complete') {
      await storage.removeDir(dir); // we already share exactly this file
      return { fileId, existed: true };
    }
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

// What we offer to other peers: only complete files.
const library = {
  get: async (fileId) => {
    const record = files.get(fileId);
    return record?.status === 'complete' ? record : null;
  },
  readPiece: (fileId, index) => storage.pieces(files.get(fileId).dir).readPiece(index),
};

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

  const info = { phase: 'connecting', progress: null, peers: [], log: [], speed: 0 };
  live.set(fileId, info);
  const controller = new AbortController();
  const measureSpeed = speedMeter();
  const done = download({
    fileId,
    findPeers: () => findPeers(fileId),
    storage: storage.pieces(record.dir),
    isBlockedPublisher: (id) => Object.hasOwn(blocked.publishers, id),
    signal: controller.signal,
    onEvent(event) {
      if (event.type === 'found') {
        Object.assign(record, { manifest: event.manifest, signature: event.signature });
        storage.saveFile(record); // now the name is known, and a restart can continue the download
        info.phase = 'downloading';
      } else if (event.type === 'peers') {
        info.peers = event.peers;
      } else if (event.type === 'progress') {
        info.progress = event;
        info.speed = measureSpeed(event.bytes);
      } else if (event.type === 'verifying') {
        info.phase = 'verifying';
        info.verify = event.total ? event.done / event.total : 1;
      } else if (event.type === 'peer-failed' || event.type === 'peer-banned') {
        info.log = [...info.log.slice(-4), `${event.peer}: ${event.reason}`];
      }
      changed();
    },
  })
    .then(async ({ manifest, signature }) => {
      Object.assign(record, { manifest, signature, status: 'complete' });
      await storage.saveFile(record);
      announce(); // now we share it too
    })
    .catch(async (err) => {
      if (err.code === 'cancelled' || !files.has(fileId)) return;
      record.status = 'failed';
      record.error = err.message;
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

// ---------------------------------------------------------------- finding and connecting to peers

/** Asks the trackers who has the file. Closest peers (by time zone) first. */
async function findPeers(fileId) {
  for (let waited = 0; !trackers.some((t) => t.connected) && waited < 5000; waited += 250) await sleep(250);
  const online = trackers.filter((t) => t.connected);
  if (!online.length) throw new Error('not connected to a tracker. Check the tracker address in Settings.');
  const answers = await Promise.allSettled(online.map(async (tracker) => (await tracker.find(fileId)).map((p) => ({ ...p, tracker }))));
  const found = new Map();
  for (const answer of answers) {
    if (answer.status !== 'fulfilled') continue;
    for (const peer of answer.value) {
      if (isHex(peer?.peerId, 32) && peer.peerId !== peerId && validRegion(peer.region) && !found.has(peer.peerId)) {
        found.set(peer.peerId, peer);
      }
    }
  }
  return [...found.values()]
    .sort((a, b) => regionDistance(region, a.region) - regionDistance(region, b.region))
    .map((peer) => {
      const label = `${describeRegion(peer.region)} #${peer.peerId.slice(0, 4)}`;
      return { id: peer.peerId, label, connect: () => connectTo(peer.tracker, peer.peerId, label) };
    });
}

/** Connects directly to another peer with WebRTC. The tracker only passes the "offer" and "answer". */
async function connectTo(tracker, remoteId, label) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const dataChannel = pc.createDataChannel('p2pshare');
  const connId = randomHex(8);
  try {
    await pc.setLocalDescription(await pc.createOffer());
    await iceGathered(pc);
    const { data } = await tracker.exchange(remoteId, { kind: 'offer', connId, sdp: pc.localDescription.sdp });
    if (data.kind === 'busy') throw new Error('this peer is busy right now');
    if (typeof data.sdp !== 'string') throw new Error('sent a broken answer');
    await pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
    await channelOpen(dataChannel, 15_000);
  } catch (err) {
    pc.close();
    throw err;
  }
  const channel = new Channel(dataChannel, { label });
  watchConnection(pc, channel);
  return channel;
}

/** Another peer wants to download from us. */
async function acceptOffer(tracker, from, { connId, sdp }) {
  if (uploads.size + pendingOffers >= MAX_UPLOAD_PEERS) {
    return tracker.send({ type: 'signal', to: from, data: { kind: 'busy', connId } });
  }
  pendingOffers++;
  let pending = true;
  const settle = () => {
    if (pending) pendingOffers--;
    pending = false;
  };
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const giveUp = setTimeout(() => {
    settle();
    pc.close();
  }, 30_000); // the peer must connect within 30 seconds
  pc.addEventListener('datachannel', ({ channel: dataChannel }) => {
    const channel = new Channel(dataChannel, { label: `peer #${from.slice(0, 4)}`, maxInFlight: 8 });
    serve(channel, library);
    watchConnection(pc, channel);
    const opened = () => {
      clearTimeout(giveUp);
      settle();
      uploads.add(channel);
      changed();
    };
    if (dataChannel.readyState === 'open') opened();
    else dataChannel.addEventListener('open', opened, { once: true });
    channel.on('close', () => {
      uploads.delete(channel);
      changed();
    });
  });
  try {
    await pc.setRemoteDescription({ type: 'offer', sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await iceGathered(pc);
    tracker.send({ type: 'signal', to: from, data: { kind: 'answer', connId, sdp: pc.localDescription.sdp } });
  } catch {
    clearTimeout(giveUp);
    settle();
    pc.close();
  }
}

function watchConnection(pc, channel) {
  channel.on('close', () => pc.close());
  pc.addEventListener('connectionstatechange', () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') channel.close(new Error('the connection was lost'));
  });
}

// Wait (at most 3 seconds) until the browser has found all the ways it can be reached.
function iceGathered(pc, timeout = 3000) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const finish = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => pc.iceGatheringState === 'complete' && finish();
    const timer = setTimeout(finish, timeout);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

function channelOpen(dataChannel, timeout) {
  return new Promise((resolve, reject) => {
    if (dataChannel.readyState === 'open') return resolve();
    const timer = setTimeout(() => reject(new Error('could not connect (a firewall or router may block it)')), timeout);
    dataChannel.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
    dataChannel.addEventListener('close', () => {
      clearTimeout(timer);
      reject(new Error('the connection was closed'));
    }, { once: true });
  });
}

// ---------------------------------------------------------------- trackers

function connectTrackers() {
  for (const tracker of trackers) tracker.stop();
  trackers = settings.trackers.map((url) => new TrackerClient(url));
}

function sharedFileIds() {
  return [...files.values()].filter((r) => r.status === 'complete').map((r) => r.fileId).slice(0, 5000);
}

function announce() {
  for (const tracker of trackers) tracker.send({ type: 'announce', files: sharedFileIds() });
}

class TrackerClient {
  constructor(url) {
    this.url = url;
    this.connected = false;
    this.stopped = false;
    this.delay = 1000;
    this.waiting = new Map();
    this.open();
  }

  open() {
    if (this.stopped) return;
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch {
      return this.retry();
    }
    this.ws = ws;
    ws.addEventListener('open', () => {
      this.connected = true;
      this.delay = 1000;
      this.send({ type: 'hello', peerId, region });
      this.send({ type: 'announce', files: sharedFileIds() });
      changed();
    });
    ws.addEventListener('message', (event) => this.onMessage(event.data));
    ws.addEventListener('close', () => {
      this.connected = false;
      for (const { reject } of this.waiting.values()) reject(new Error('lost the connection to the tracker'));
      this.waiting.clear();
      changed();
      this.retry();
    });
  }

  retry() {
    if (this.stopped) return;
    this.timer = setTimeout(() => this.open(), this.delay);
    this.delay = Math.min(this.delay * 2, 30_000); // wait longer after each failed try
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.ws?.close();
  }

  send(message) {
    if (!this.connected || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  wait(key, timeout) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(key);
        reject(new Error('the tracker did not answer in time'));
      }, timeout);
      this.waiting.set(key, {
        resolve: (value) => (clearTimeout(timer), resolve(value)),
        reject: (err) => (clearTimeout(timer), reject(err)),
      });
    });
  }

  settle(key, outcome, value) {
    const waiter = this.waiting.get(key);
    if (!waiter) return;
    this.waiting.delete(key);
    waiter[outcome](value);
  }

  async find(fileId) {
    const rid = randomHex(8);
    const answer = this.wait(`find:${rid}`, 8000);
    this.send({ type: 'find', rid, fileId });
    const { peers } = await answer;
    return Array.isArray(peers) ? peers : [];
  }

  /** Sends our "offer" to a peer and waits for its "answer". */
  async exchange(to, data) {
    const answer = this.wait(`conn:${data.connId}`, 15_000);
    this.send({ type: 'signal', to, data });
    const reply = await answer;
    if (reply.from !== to) throw new Error('got an answer from the wrong peer');
    return reply;
  }

  onMessage(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message?.type === 'peers') {
      this.settle(`find:${message.rid}`, 'resolve', message);
    } else if (message?.type === 'signal') {
      onSignal(this, message.from, message.data);
    } else if (message?.type === 'error') {
      if (message.rid) this.settle(`find:${message.rid}`, 'reject', new Error(String(message.message ?? 'tracker error')));
      if (message.connId) this.settle(`conn:${message.connId}`, 'reject', new Error('that peer went offline'));
    }
  }
}

// Messages from other peers, passed on by a tracker. They come from strangers, so check everything.
function onSignal(tracker, from, data) {
  if (!isHex(from, 32) || data === null || typeof data !== 'object' || !isHex(data.connId, 16)) return;
  if (data.kind === 'offer' && typeof data.sdp === 'string' && data.sdp.length < 50_000) {
    acceptOffer(tracker, from, data);
  } else if (data.kind === 'answer' || data.kind === 'busy') {
    tracker.settle(`conn:${data.connId}`, 'resolve', { from, data });
  }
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
      error: record.error ?? null,
      addedAt: record.addedAt,
    });
  }
  list.sort((a, b) => b.addedAt - a.addedAt);
  return {
    online: trackers.some((t) => t.connected),
    trackers: trackers.map((t) => ({ url: t.url, connected: t.connected })),
    me: { publisherId: identity.publisherId, region: describeRegion(region) },
    uploads: uploads.size,
    trusted: Object.entries(trusted).map(([id, name]) => ({ id, name })),
    blocked: Object.entries(blocked).flatMap(([kind, ids]) => Object.keys(ids).map((id) => ({ kind, id }))),
    files: list,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
