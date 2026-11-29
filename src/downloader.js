// Downloads one file from many peers at the same time, checking every single chunk.
//
//   1. connect to the peers
//   2. get the manifest and check it (it matches the file ID, and the publisher's signature is real)
//   3. download chunks from all peers in parallel, checking each chunk's fingerprint
//   4. check the fingerprint of the whole file
//   5. save it under a cleaned-up name
//   6. safety: mark it as "from the internet" and scan it with Windows Defender
//   7. share it ourselves, so the next person can download from us too
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { APP, PROTOCOL_VERSION } from './config.js';
import { connect } from './protocol.js';
import { checkManifest, isHex } from './manifest.js';
import { sha256, sha256File } from './crypto.js';
import { safeFileName, fileRisk, markAsDownloaded, scanWithDefender } from './safety.js';

const REQUESTS_PER_PEER = 4; // how many chunks we ask one peer for at the same time

export async function download({ fileId, peers, outDir, store, scan = true, onEvent = () => {} }) {
  fileId = String(fileId ?? '').trim().toLowerCase();
  if (!isHex(fileId, 64)) throw new Error('that is not a valid file ID (it is 64 characters of 0-9 and a-f)');
  const blocked = store.blocked();
  if (Object.hasOwn(blocked.files, fileId)) throw new Error(`you blocked this file (${blocked.files[fileId]})`);
  const existing = store.getShared(fileId);
  if (existing && existsSync(existing.path)) return { alreadyHad: true, path: existing.path, manifest: existing.manifest };

  await fs.mkdir(outDir, { recursive: true });
  const partPath = path.join(outDir, `${fileId.slice(0, 16)}.p2pshare-part`);

  // Steps 1-4
  const connections = await connectToPeers([...new Set(peers)], onEvent);
  let manifest;
  try {
    const found = await getManifest(connections, fileId, onEvent);
    manifest = found.manifest;
    if (Object.hasOwn(blocked.publishers, manifest.publisher)) {
      throw new Error(`you blocked the publisher of this file (${blocked.publishers[manifest.publisher]})`);
    }
    onEvent({ type: 'found', manifest, peers: found.sources.map((conn) => conn.label) });

    const file = await fs.open(partPath, 'w');
    try {
      await downloadChunks({ fileId, manifest, sources: found.sources, file, onEvent });
    } finally {
      await file.close();
    }

    onEvent({ type: 'verifying' });
    if ((await sha256File(partPath)) !== manifest.fileHash) {
      throw new Error("the finished file does not match the publisher's fingerprint, so it was deleted");
    }
  } catch (err) {
    await fs.rm(partPath, { force: true }).catch(() => {});
    throw explainFileError(err);
  } finally {
    for (const conn of connections) conn.close();
  }

  // Step 5. The name came from a stranger, so it is cleaned first.
  const finalPath = freePath(outDir, safeFileName(manifest.name));
  await fs.rename(partPath, finalPath).catch((err) => {
    throw explainFileError(err);
  });

  // Step 6
  const markedAsInternet = await markAsDownloaded(finalPath);
  let scanResult = { status: 'skipped' };
  if (scan) {
    onEvent({ type: 'scanning' });
    scanResult = await scanWithDefender(finalPath);
  }
  if (scanResult.status === 'threat' || !existsSync(finalPath)) {
    await fs.rm(finalPath, { force: true }).catch(() => {});
    store.block('files', fileId, 'an antivirus found a threat in it');
    const message = scanResult.status === 'threat'
      ? 'Windows Defender found a threat in this file! It was deleted and blocked.'
      : 'the file disappeared right after downloading. Your antivirus most likely removed it because it found a threat. It is now blocked.';
    throw Object.assign(new Error(message), { code: 'threat' });
  }

  // Step 7
  store.addShared(fileId, finalPath, manifest);
  return { path: finalPath, manifest, risk: fileRisk(path.basename(finalPath)), scan: scanResult, markedAsInternet };
}

async function connectToPeers(addresses, onEvent) {
  if (!addresses.length) throw new Error('which peer should we download from? Add --peer <ip:port>');
  const attempts = await Promise.allSettled(
    addresses.map(async (address) => {
      const conn = await connect(address);
      try {
        const { header } = await conn.request({ type: 'hello', app: APP, version: PROTOCOL_VERSION }, 10_000);
        if (header.app !== APP || header.version !== PROTOCOL_VERSION) throw new Error('it runs a different app or version');
        return conn;
      } catch (err) {
        conn.close();
        throw err;
      }
    }),
  );
  const connections = [];
  attempts.forEach((attempt, i) => {
    if (attempt.status === 'fulfilled') connections.push(attempt.value);
    else onEvent({ type: 'peer-failed', peer: addresses[i], reason: attempt.reason.message });
  });
  if (!connections.length) throw new Error('could not connect to any peer');
  return connections;
}

async function getManifest(connections, fileId, onEvent) {
  let manifest = null;
  const sources = [];
  await Promise.all(
    connections.map(async (conn) => {
      try {
        const { header } = await conn.request({ type: 'get-manifest', fileId });
        checkManifest(header.manifest, fileId); // throws if the peer lies
        manifest = header.manifest;
        sources.push(conn);
      } catch (err) {
        conn.close();
        onEvent({ type: 'peer-failed', peer: conn.label, reason: err.code === 'not-found' ? 'does not have this file' : err.message });
      }
    }),
  );
  if (!manifest) throw new Error('none of the peers could give us this file');
  return { manifest, sources };
}

// Every peer gets a few "workers". Each worker takes the next missing chunk, downloads it and checks it.
// If a peer sends a bad chunk, it is disconnected and the chunk goes back to the list for another peer.
async function downloadChunks({ fileId, manifest, sources, file, onEvent }) {
  const total = manifest.chunks.length;
  const todo = [...manifest.chunks.keys()]; // chunk numbers we still need
  const dropped = new Set();
  const sleeping = []; // workers waiting until there is work again
  let done = 0;
  let bytes = 0;
  let fatalError = null;

  const wakeAll = () => sleeping.splice(0).forEach((wake) => wake());
  const giveBack = (index) => {
    todo.push(index);
    wakeAll();
  };
  const drop = (conn, reason, banned = false) => {
    if (dropped.has(conn)) return;
    dropped.add(conn);
    conn.close();
    onEvent({ type: banned ? 'peer-banned' : 'peer-failed', peer: conn.label, reason });
    wakeAll();
  };

  async function nextChunk() {
    while (!fatalError && done < total && dropped.size < sources.length) {
      if (todo.length) return todo.shift();
      await new Promise((resolve) => sleeping.push(resolve));
    }
    return null;
  }

  async function worker(conn) {
    while (!dropped.has(conn)) {
      const index = await nextChunk();
      if (index === null) return;
      if (dropped.has(conn)) return giveBack(index);

      let data;
      try {
        ({ body: data } = await conn.request({ type: 'get-chunk', fileId, index }));
      } catch (err) {
        giveBack(index);
        return drop(conn, err.message);
      }
      if (sha256(data) !== manifest.chunks[index]) {
        giveBack(index);
        return drop(conn, `sent a corrupted chunk (#${index}), so it was disconnected and banned`, true);
      }
      try {
        await file.write(data, 0, data.length, index * manifest.chunkSize);
      } catch (err) {
        fatalError = err;
        return wakeAll();
      }
      done++;
      bytes += data.length;
      onEvent({ type: 'progress', done, total, bytes, size: manifest.size, peer: conn.label });
      if (done === total) wakeAll();
    }
  }

  await Promise.all(sources.flatMap((conn) => Array.from({ length: REQUESTS_PER_PEER }, () => worker(conn))));
  if (fatalError) throw fatalError;
  if (done < total) throw new Error('all peers failed or left before the download was finished');
}

// "video.mp4" is taken? Then use "video (1).mp4", "video (2).mp4", ...
function freePath(dir, name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let i = 0; ; i++) {
    const candidate = path.join(dir, i === 0 ? name : `${base} (${i})${ext}`);
    if (!existsSync(candidate)) return candidate;
  }
}

// If an antivirus deletes or locks the file while we work on it, say so instead of a cryptic error.
function explainFileError(err) {
  if (err.path && ['ENOENT', 'EPERM', 'EACCES', 'EBUSY'].includes(err.code)) {
    return Object.assign(
      new Error(`could not use the downloaded file (${err.code}). Check the folder is writable, or your antivirus may have blocked the file.`),
      { code: err.code },
    );
  }
  return err;
}
