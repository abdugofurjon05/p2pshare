// Seeding (answering other peers) and downloading (getting one file from many peers at once).
// Like in BitTorrent, a peer that is still downloading a file already shares the pieces it has.
import { APP, FORMAT, checkManifest, pieceLength } from './manifest.js';
import { sha256Hex, createSha256 } from './crypto.js';

// A "bitfield" is a list of yes/no answers, 1 bit per piece: "do you have piece number i?"
export const hasBit = (bits, index) => (bits[index >> 3] & (1 << (index & 7))) !== 0;
const clearBit = (bits, index) => (bits[index >> 3] &= ~(1 << (index & 7)));
export function bitfieldOf(indexes, count) {
  const bits = new Uint8Array(Math.ceil(count / 8));
  for (const index of indexes) if (index >= 0 && index < count) bits[index >> 3] |= 1 << (index & 7);
  return bits;
}

/**
 * Answers the requests of another peer on one channel.
 *   library.get(fileId)              -> { manifest, signature } if we share that file, else null
 *   library.have(fileId)             -> optional: a bitfield of the pieces we have, or null for "all of them"
 *   library.readPiece(fileId, index) -> the bytes of that piece, or null if we do not have it (yet)
 *   library.sent(fileId, bytes)      -> optional: told how much we sent, for the statistics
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
    case 'have': {
      await sharedFile(library, message.fileId);
      const bits = (await library.have?.(message.fileId)) ?? null;
      return bits ? [{ type: 'have', all: false }, bits] : [{ type: 'have', all: true }];
    }
    case 'piece': {
      const { manifest } = await sharedFile(library, message.fileId);
      const { index } = message;
      if (!Number.isInteger(index) || index < 0 || index >= manifest.pieces.length) {
        throw publicError('bad-request', 'there is no piece with that number');
      }
      const data = await library.readPiece(message.fileId, index);
      if (!data) throw publicError('missing', 'this peer does not have that piece yet');
      // Never send data that we know is wrong.
      if ((await sha256Hex(data)) !== manifest.pieces[index]) {
        throw publicError('damaged', 'this peer has a damaged copy of that piece');
      }
      library.sent?.(message.fileId, data.length);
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
 *   onEvent      -> reports for the screen: searching, found, peers, progress, waiting,
 *                   peer-failed, peer-banned, verifying
 *   rounds       -> how many times to look for peers (Infinity = until it works or is cancelled)
 *   retryDelay   -> how long to wait before the next round: a number (x round) or round => ms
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
  const delayFor = typeof retryDelay === 'function' ? retryDelay : (round) => retryDelay * round;
  const banned = new Set(); // peers that lied to us
  let file = null; // { manifest, signature }, once a peer sent a valid one
  let todo = null; // the piece numbers we still need
  const progress = { done: 0, total: 0, bytes: 0, size: 0 };

  for (let round = 1; ; round++) {
    throwIfCancelled(signal);
    onEvent({ type: 'searching' });
    let problem = null;
    let candidates = [];
    try {
      const found = await findPeers();
      candidates = found.filter((candidate) => !banned.has(candidate.id)).slice(0, maxPeers);
      if (found.length && !candidates.length) problem = 'the peers who have this file sent bad data and were banned';
    } catch (err) {
      problem = err.message;
    }
    const sources = await openSources(candidates, fileId, banned, onEvent);
    try {
      throwIfCancelled(signal);
      if (sources.length) {
        if (!file) {
          file = sources[0].file;
          if (isBlockedPublisher(file.manifest.publisher)) throw new Error('you blocked the publisher of this file');
          todo = await missingPieces(file.manifest, storage, progress);
          onEvent({ type: 'found', ...file });
          onEvent({ type: 'progress', ...progress }); // pieces we already had from an earlier try
        }
        onEvent({ type: 'peers', peers: sources.map(({ candidate, rtt, has }) => ({ label: candidate.label, rtt, partial: has !== null })) });
        await fetchPieces({ fileId, manifest: file.manifest, sources, todo, storage, banned, progress, onEvent, requestsPerPeer, signal });
        throwIfCancelled(signal);
        if (todo.length === 0) break;
      }
    } finally {
      for (const source of sources) source.channel.close();
    }

    if (!problem) {
      if (sources.length) problem = 'the peers went offline, or none of them has the missing pieces yet';
      else if (candidates.length) problem = file ? 'could not connect to the peers who have this file' : 'none of the peers could send this file';
      else problem = file ? 'nobody who has this file is online right now' : 'nobody online has this file right now';
    }
    if (round >= rounds) throw new Error(problem);
    const wait = delayFor(round);
    onEvent({ type: 'waiting', reason: problem, retryIn: wait });
    await sleep(wait, signal);
  }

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

// Which pieces do we still need? (After an interrupted download, some are already stored.)
async function missingPieces(manifest, storage, progress) {
  const todo = [];
  progress.total = manifest.pieces.length;
  progress.size = manifest.size;
  for (let index = 0; index < progress.total; index++) {
    if (await storage.hasPiece(index)) {
      progress.done++;
      progress.bytes += pieceLength(manifest, index);
    } else {
      todo.push(index);
    }
  }
  return todo;
}

// Connects to the candidates, says hello, measures the ping, and asks for the manifest and for the
// list of pieces the peer has.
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
        const has = await askHave(channel, fileId, header.manifest.pieces.length);
        const file = { manifest: header.manifest, signature: header.signature };
        sources.push({ candidate, channel, rtt, has, checkedAt: Date.now(), file });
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

/** Which pieces does this peer have? null means "all of them". */
async function askHave(channel, fileId, count) {
  try {
    const { header, body } = await channel.request({ type: 'have', fileId }, 10_000);
    if (header.all === true) return null;
    if (body.length !== Math.ceil(count / 8)) throw new Error('sent a broken list of pieces');
    return body.slice();
  } catch (err) {
    if (err.code === 'unknown-request') return null; // an older version: it only shares complete files
    throw err;
  }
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

// Every source gets a few "workers". A worker takes the next missing piece that its peer has,
// downloads it and checks its fingerprint. A peer that sends a bad piece is disconnected and banned,
// and the piece goes back on the list for another peer. Faster peers finish sooner, so they send more.
// A peer that is still downloading itself is asked again every few seconds which pieces it has now.
async function fetchPieces({ fileId, manifest, sources, todo, storage, banned, progress, onEvent, requestsPerPeer, signal }) {
  const count = manifest.pieces.length;
  const dropped = new Set();
  const sleeping = [];
  let remaining = todo.length;
  let busy = 0; // pieces that are being downloaded or stored right now
  let fatalError = null;
  let stuck = false;

  const has = (source, index) => source.has === null || hasBit(source.has, index);
  const active = () => sources.filter((source) => !dropped.has(source));
  const someoneCanHelp = () => todo.some((index) => active().some((source) => has(source, index)));
  const wakeAll = () => sleeping.splice(0).forEach((wake) => wake());
  const nap = () => new Promise((resolve) => {
    sleeping.push(resolve);
    setTimeout(resolve, 3000);
  });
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

  async function nextPieceFor(source) {
    for (;;) {
      if (fatalError || stuck || remaining === 0 || dropped.has(source)) return null;
      const position = todo.findIndex((index) => has(source, index));
      if (position >= 0) {
        busy++; // counted at the same moment it is taken, so no other worker thinks nobody is working
        return todo.splice(position, 1)[0];
      }
      // This peer has nothing we need right now.
      const fresh = (s) => s.has === null || Date.now() - s.checkedAt < 3000;
      if (source.has !== null && !fresh(source)) {
        // It is still downloading too: ask which pieces it has now.
        source.checkedAt = Date.now();
        try {
          source.has = await askHave(source.channel, fileId, count);
        } catch (err) {
          drop(source, err.message);
          return null;
        }
        wakeAll();
        continue;
      }
      if (busy === 0 && !someoneCanHelp() && active().every(fresh)) {
        // Nobody can give us the missing pieces now: end this round, and look for peers again later.
        stuck = true;
        wakeAll();
        return null;
      }
      await nap();
    }
  }

  async function worker(source) {
    for (;;) {
      const index = await nextPieceFor(source);
      if (index === null) return;
      try {
        let data;
        try {
          ({ body: data } = await source.channel.request({ type: 'piece', fileId, index }));
        } catch (err) {
          giveBack(index);
          if (err.code !== 'missing') return drop(source, err.message);
          // It does not have this piece after all (yet): remember that, and ask another peer.
          if (source.has === null) source.has = bitfieldOf([...Array(count).keys()], count);
          clearBit(source.has, index);
          continue;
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
      } finally {
        busy--;
        wakeAll();
      }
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
