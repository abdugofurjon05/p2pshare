// Run with: npm test
// Every test runs several peers on this computer (127.0.0.1), each with its own data folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { Store } from '../cli/src/store.js';
import { createManifest, checkManifest, manifestId } from '../cli/src/manifest.js';
import { canonicalJson, sign } from '../cli/src/crypto.js';
import { startServer } from '../cli/src/server.js';
import { Connection } from '../cli/src/protocol.js';
import { download } from '../cli/src/downloader.js';
import { safeFileName, fileRisk } from '../cli/src/safety.js';

const CHUNK = 64 * 1024; // small chunks, so small test files still have many chunks
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p2pshare-test-'));
const cleanups = [];

after(async () => {
  for (const cleanup of cleanups) await cleanup();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

function peer(name) {
  const store = new Store(path.join(tmp, name));
  return { store, identity: store.identity(), downloads: path.join(tmp, `${name}-downloads`) };
}

async function shareRandomFile(owner, name, size) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, crypto.randomBytes(size));
  const { fileId, manifest } = await createManifest(file, owner.identity, { chunkSize: CHUNK });
  owner.store.addShared(fileId, file, manifest);
  return { file, fileId, manifest };
}

async function goOnline(owner) {
  const server = await startServer(owner.store, { port: 0, host: '127.0.0.1' });
  cleanups.push(() => server.stop());
  return `127.0.0.1:${server.port}`;
}

// A peer controlled by an attacker. It answers every request however `answer` decides.
async function evilPeer(answer) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    new Connection(socket).on('request', (msg, body, reply) => answer(msg, reply));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    sockets.forEach((socket) => socket.destroy());
    return new Promise((resolve) => server.close(resolve));
  });
  return `127.0.0.1:${server.address().port}`;
}

const sameBytes = (a, b) => fs.readFileSync(a).equals(fs.readFileSync(b));

test('a file downloads from two peers at the same time and arrives identical', async () => {
  const alice = peer('alice');
  const bob = peer('bob');
  const carol = peer('carol');
  const { file, fileId } = await shareRandomFile(alice, 'holiday.mp4', 1_000_000); // 16 chunks
  const aliceAddress = await goOnline(alice);

  // Bob downloads from Alice. After that, Bob shares the file too.
  const bobCopy = await download({ fileId, peers: [aliceAddress], outDir: bob.downloads, store: bob.store, scan: false });
  assert.ok(sameBytes(bobCopy.path, file));
  const bobAddress = await goOnline(bob);

  // Carol downloads from both of them. Both should send her some chunks.
  const sentBy = new Set();
  const result = await download({
    fileId,
    peers: [aliceAddress, bobAddress],
    outDir: carol.downloads,
    store: carol.store,
    onEvent: (event) => event.type === 'progress' && sentBy.add(event.peer),
  });
  assert.ok(sameBytes(result.path, file));
  assert.equal(path.basename(result.path), 'holiday.mp4');
  assert.deepEqual([...sentBy].sort(), [aliceAddress, bobAddress].sort());
  assert.ok(['clean', 'unavailable'].includes(result.scan.status), `scan result: ${result.scan.status}`);
  assert.ok(carol.store.getShared(fileId), 'Carol shares the file now too');
});

test('a peer that sends corrupted chunks is banned, and the download still works', async () => {
  const alice = peer('alice2');
  const carol = peer('carol2');
  const { file, fileId, manifest } = await shareRandomFile(alice, 'song.mp3', 500_000);
  const aliceAddress = await goOnline(alice);
  const malloryAddress = await evilPeer((msg, reply) => {
    if (msg.type === 'hello') reply({ type: 'hello', app: 'p2pshare', version: 1 });
    else if (msg.type === 'get-manifest') reply({ type: 'manifest', manifest });
    else reply({ type: 'chunk', index: msg.index }, crypto.randomBytes(CHUNK)); // garbage instead of the real chunk
  });

  const events = [];
  const result = await download({
    fileId,
    peers: [malloryAddress, aliceAddress],
    outDir: carol.downloads,
    store: carol.store,
    scan: false,
    onEvent: (event) => events.push(event),
  });
  assert.ok(sameBytes(result.path, file));
  assert.ok(events.some((e) => e.type === 'peer-banned' && e.peer === malloryAddress), 'Mallory was banned');
});

test('a fake or changed manifest is rejected', async () => {
  const alice = peer('alice3');
  const mallory = peer('mallory3');
  const { fileId, manifest } = await shareRandomFile(alice, 'app.exe', 200_000);
  assert.doesNotThrow(() => checkManifest(manifest, fileId));

  // Someone changes the manifest: it no longer matches the file ID.
  const changed = { ...manifest, name: 'other.exe' };
  assert.throws(() => checkManifest(changed, fileId), /fake manifest/);

  // Even with the new ID, nobody can fake Alice's signature.
  assert.throws(() => checkManifest(changed, manifestId(changed)), /forged/);

  // Mallory signs it with her own key, but still claims Alice is the publisher.
  const { signature, ...unsigned } = changed;
  const forged = { ...unsigned, signature: sign(canonicalJson(unsigned), mallory.identity.privateKey) };
  assert.throws(() => checkManifest(forged, manifestId(forged)), /forged/);

  // Over the network: a peer that sends a changed manifest is ignored.
  const carol = peer('carol3');
  const liar = await evilPeer((msg, reply) => {
    if (msg.type === 'hello') reply({ type: 'hello', app: 'p2pshare', version: 1 });
    else reply({ type: 'manifest', manifest: changed });
  });
  const events = [];
  await assert.rejects(
    download({ fileId, peers: [liar], outDir: carol.downloads, store: carol.store, scan: false, onEvent: (e) => events.push(e) }),
    /none of the peers/,
  );
  assert.ok(events.some((e) => e.type === 'peer-failed' && /fake manifest/.test(e.reason)));
});

test('blocked files and blocked publishers are refused', async () => {
  const alice = peer('alice4');
  const carol = peer('carol4');
  const { fileId } = await shareRandomFile(alice, 'tool.exe', 100_000);
  const aliceAddress = await goOnline(alice);
  const options = { fileId, peers: [aliceAddress], outDir: carol.downloads, store: carol.store, scan: false };

  carol.store.block('publishers', alice.identity.publisherId, 'test');
  await assert.rejects(download(options), /blocked the publisher/);

  carol.store.block('files', fileId, 'test');
  await assert.rejects(download(options), /blocked this file/);
});

test('a peer that announces a giant message is disconnected', async () => {
  const address = await goOnline(peer('dave'));
  const [host, port] = address.split(':');
  const socket = net.connect(Number(port), host);
  socket.on('error', () => {});
  await new Promise((resolve) => socket.once('connect', resolve));
  const closed = new Promise((resolve) => socket.once('close', resolve));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(0xffffffff); // "a 4 GB message is coming"
  socket.write(length);
  await closed; // the peer hung up on us instead of trying to receive 4 GB
});

test('sharing the same file twice gives the same file ID', async () => {
  const alice = peer('alice5');
  const file = path.join(tmp, 'same.txt');
  fs.writeFileSync(file, 'hello');
  const first = await createManifest(file, alice.identity, { chunkSize: CHUNK });
  const second = await createManifest(file, alice.identity, { chunkSize: CHUNK });
  assert.equal(first.fileId, second.fileId);
});

test('dangerous file names are cleaned and risky file types are detected', () => {
  assert.equal(safeFileName('..\\..\\Windows\\System32\\evil.dll'), 'evil.dll');
  assert.equal(safeFileName('../../.ssh/authorized_keys'), 'authorized_keys');
  assert.equal(safeFileName('CON.txt'), '_CON.txt');
  assert.equal(safeFileName('photo‮gnp.exe'), 'photognp.exe');
  assert.equal(safeFileName('a<b>c:d|e?.mp4'), 'a_b_c_d_e_.mp4');
  assert.equal(safeFileName('movie.mp4                .exe'), 'movie.mp4 .exe');
  assert.equal(safeFileName('notes.txt. . .'), 'notes.txt');
  assert.equal(safeFileName('..'), 'download');

  assert.equal(fileRisk('holiday.mp4').level, 'low');
  assert.equal(fileRisk('photos.zip').level, 'medium');
  assert.equal(fileRisk('setup.exe').level, 'high');
  const disguised = fileRisk('movie.mp4 .exe');
  assert.equal(disguised.level, 'high');
  assert.match(disguised.reasons[0], /pretends to be a \.mp4/);
});
