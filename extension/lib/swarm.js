// Seeding (answering other peers) and downloading (getting one file from many peers at once).
import { APP, FORMAT, checkManifest, pieceLength } from './manifest.js';
import { sha256Hex, createSha256 } from './crypto.js';

/**
 * Answers the requests of another peer on one channel.
 *   library.get(fileId)              -> { manifest, signature } if we share that file, else null
 *   library.readPiece(fileId, index) -> the bytes of that piece, or null
 */
export function serve(channel, library) {
  channel.on('request', async (message, body, reply) => {
    try {
      reply(...(await answer(message, library)));
    } catch (err) {
      reply({
        type: 'error',
        code: err.public ? err.code : 'unavailable',
        message: err.public ? err.message : 'not available right now',
      });
    }
  });
}

async function answer(message, library) {
  switch (message.type) {
    case 'hello':
      return [{ type: 'hello', app: APP, format: FORMAT }];
    case 'ping':
      return [{ type: 'pong' }];
    case 'manifest': {
      const { manifest, signature } = await sharedFile(library, message.fileId);
      return [{ type: 'manifest', manifest, signature }];
    }
    case 'piece': {
      const { manifest } = await sharedFile(library, message.fileId);
      const { index } = message;
      if (!Number.isInteger(index) || index < 0 || index >= manifest.pieces.length) {
        throw publicError('bad-request', 'there is no piece with that number');
      }
      const data = await library.readPiece(message.fileId, index);
      // Never send data that we know is wrong.
      if (!data || (await sha256Hex(data)) !== manifest.pieces[index]) {
        throw publicError('damaged', 'this peer has a damaged copy of that piece');
      }
      return [{ type: 'piece', index }, data];
    }
    default:
      throw publicError('unknown-request', 'unknown request');
  }
}

async function sharedFile(library, fileId) {
  const file = typeof fileId === 'string' ? await library.get(fileId) : null;
  if (!file) throw publicError('not-found', 'this peer does not share that file');
  return file;
}

function publicError(code, message) {
  return Object.assign(new Error(message), { code, public: true });
}

/**
 * Downloads one file from several peers at the same time.
 *   findPeers()  -> candidates, closest first: [{ id, label, connect() -> Promise<Channel> }]
 *   storage      -> { hasPiece(i), putPiece(i, bytes), readPiece(i) } for this file
 *   onEvent      -> reports for the screen: found, peers, progress, peer-failed, peer-banned, verifying
 * Returns { manifest, signature } once every piece AND the whole file are checked.
 */
export async function download({
  fileId,
  findPeers,
  storage,
  isBlockedPublisher = () => false,
  onEvent = () => {},
  signal,
  maxPeers = 5,
  requestsPerPeer = 4,
  rounds = 3,
  retryDelay = 3000,
}) {
  const banned = new Set(); // peers that lied to us
  let file = null; // { manifest, signature }, once a peer sent a valid one
  let todo = null; // the piece numbers we still need
  let sawPeers = false;
  const progress = { done: 0, total: 0, bytes: 0, size: 0 };

  for (let round = 1; round <= rounds; round++) {
    if (round > 1) await sleep(retryDelay * (round - 1), signal);
    throwIfCancelled(signal);
    const candidates = (await findPeers()).filter((candidate) => !banned.has(candidate.id)).slice(0, maxPeers);
    sawPeers ||= candidates.length > 0;
    const sources = await openSources(candidates, fileId, banned, onEvent);
    try {
      throwIfCancelled(signal);
      if (!sources.length) continue;
      if (!file) {
        file = sources[0].file;
        if (isBlockedPublisher(file.manifest.publisher)) throw new Error('you blocked the publisher of this file');
        todo = [];
        progress.total = file.manifest.pieces.length;
        progress.size = file.manifest.size;
        for (let index = 0; index < progress.total; index++) {
          if (await storage.hasPiece(index)) {
            progress.done++; // we already have it (from an earlier, interrupted download)
            progress.bytes += pieceLength(file.manifest, index);
          } else {
            todo.push(index);
          }
        }
        onEvent({ type: 'found', ...file });
      }
      onEvent({ type: 'peers', peers: sources.map(({ candidate, rtt }) => ({ label: candidate.label, rtt })) });
      await fetchPieces({ fileId, manifest: file.manifest, sources, todo, storage, banned, progress, onEvent, requestsPerPeer, signal });
      throwIfCancelled(signal);
      if (todo.length === 0) break;
    } finally {
      for (const source of sources) source.channel.close();
    }
  }

  if (!file) throw new Error(sawPeers ? 'none of the peers could send this file' : 'nobody online has this file right now');
  if (todo.length > 0) throw new Error('the peers went offline before the download was finished. Try again later.');

  // Last check: the fingerprint of the whole file. This also proves that the SHA-256 we show
  // (for example for VirusTotal) really belongs to this file.
  const { manifest } = file;
  const wholeFile = createSha256();
  for (let index = 0; index < manifest.pieces.length; index++) {
    if (index % 32 === 0) onEvent({ type: 'verifying', done: index, total: manifest.pieces.length });
    const piece = await storage.readPiece(index);
    if (!piece) throw new Error('a piece of the file went missing');
    wholeFile.update(piece);
  }
  if (wholeFile.hex() !== manifest.fileHash) {
    throw Object.assign(new Error("the file does not match the publisher's fingerprint, so it was deleted"), { code: 'bad-file' });
  }
  return file;
}

// Connects to the candidates, says hello, measures the ping and asks for the manifest.
async function openSources(candidates, fileId, banned, onEvent) {
  const sources = [];
  await Promise.all(
    candidates.map(async (candidate) => {
      let channel;
      try {
        channel = await candidate.connect();
        const hello = await channel.request({ type: 'hello', app: APP, format: FORMAT }, 10_000);
        if (hello.header.app !== APP || hello.header.format !== FORMAT) throw new Error('it runs a different version of p2pshare');
        const rtt = await measurePing(channel);
        const { header } = await channel.request({ type: 'manifest', fileId });
        await checkManifest(header.manifest, header.signature, fileId); // throws if the peer lies
        sources.push({ candidate, channel, rtt, file: { manifest: header.manifest, signature: header.signature } });
      } catch (err) {
        channel?.close();
        if (err.code === 'bad-manifest') banned.add(candidate.id);
        const reason = err.code === 'not-found' ? 'does not have this file' : err.message;
        onEvent({ type: 'peer-failed', peer: candidate.label, reason });
      }
    }),
  );
  return sources.sort((a, b) => a.rtt - b.rtt); // the fastest (closest) peers first
}

async function measurePing(channel, times = 3) {
  let best = Infinity;
  for (let i = 0; i < times; i++) {
    const start = performance.now();
    await channel.request({ type: 'ping' }, 10_000);
    best = Math.min(best, performance.now() - start);
  }
  return Math.round(best);
}

// Every source gets a few "workers". A worker takes the next missing piece, downloads it and checks
// its fingerprint. A peer that sends a bad piece is disconnected and banned, and the piece goes
// back on the list for another peer. Faster peers finish sooner, so they automatically send more.
async function fetchPieces({ fileId, manifest, sources, todo, storage, banned, progress, onEvent, requestsPerPeer, signal }) {
  const dropped = new Set();
  const sleeping = [];
  let remaining = todo.length;
  let fatalError = null;

  const wakeAll = () => sleeping.splice(0).forEach((wake) => wake());
  const giveBack = (index) => {
    todo.push(index);
    wakeAll();
  };
  const drop = (source, reason, ban = false) => {
    if (dropped.has(source)) return;
    dropped.add(source);
    if (ban) banned.add(source.candidate.id);
    source.channel.close();
    if (!signal?.aborted) onEvent({ type: ban ? 'peer-banned' : 'peer-failed', peer: source.candidate.label, reason });
    wakeAll();
  };
  const onAbort = () => sources.forEach((source) => drop(source, 'cancelled'));
  signal?.addEventListener('abort', onAbort);

  async function nextPiece() {
    while (!fatalError && remaining > 0 && dropped.size < sources.length) {
      if (todo.length) return todo.shift();
      await new Promise((resolve) => sleeping.push(resolve));
    }
    return null;
  }

  async function worker(source) {
    while (!dropped.has(source)) {
      const index = await nextPiece();
      if (index === null) return;
      if (dropped.has(source)) return giveBack(index);
      let data;
      try {
        ({ body: data } = await source.channel.request({ type: 'piece', fileId, index }));
      } catch (err) {
        giveBack(index);
        return drop(source, err.message);
      }
      if ((await sha256Hex(data)) !== manifest.pieces[index]) {
        giveBack(index);
        return drop(source, `sent a damaged piece (#${index}), so it was disconnected and banned`, true);
      }
      try {
        await storage.putPiece(index, data);
      } catch (err) {
        fatalError = err;
        return wakeAll();
      }
      remaining--;
      progress.done++;
      progress.bytes += data.length;
      onEvent({ type: 'progress', ...progress, peer: source.candidate.label });
      if (remaining === 0) wakeAll();
    }
  }

  try {
    await Promise.all(sources.flatMap((source) => Array.from({ length: requestsPerPeer }, () => worker(source))));
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  if (fatalError) throw fatalError;
}

function throwIfCancelled(signal) {
  if (signal?.aborted) throw Object.assign(new Error('download cancelled'), { code: 'cancelled' });
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
