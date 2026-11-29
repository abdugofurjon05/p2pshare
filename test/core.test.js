// Tests for the extension's core logic, run in Node.js:  npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIdentity, sign } from '../extension/lib/crypto.js';
import { checkManifest, fileIdOf } from '../extension/lib/manifest.js';
import { Channel } from '../extension/lib/channel.js';
import { download } from '../extension/lib/swarm.js';
import { regionDistance, describeRegion, validRegion } from '../extension/lib/region.js';
import { safeFileName, fileRisk, fileKind, mediaType } from '../extension/lib/safety.js';
import { findFileId, linkFor } from '../extension/lib/links.js';
import { concatBytes, fromHex } from '../extension/lib/bytes.js';
import { transportPair, memoryPieces, shareBytes, honestPeer, evilPeer, randomBytes, sameBytes } from './helpers.js';

const PIECE = 64 * 1024; // small pieces, so small test files still have many pieces
const fast = { retryDelay: 10 }; // do not wait 3 seconds between rounds in tests
const joinPieces = (storage, count) => concatBytes(Array.from({ length: count }, (_, i) => storage.pieces.get(i)));

// Answers like an honest peer for hello/ping/manifest, and lets `pieceAnswer` handle pieces.
const pretendToBeHonest = (shared, pieceAnswer) => (message, reply) => {
  if (message.type === 'hello') reply({ type: 'hello', app: 'p2pshare', format: 2 });
  else if (message.type === 'ping') reply({ type: 'pong' });
  else if (message.type === 'manifest') reply({ type: 'manifest', manifest: shared.manifest, signature: shared.signature });
  else if (message.type === 'have') reply({ type: 'have', all: true });
  else pieceAnswer(message, reply);
};

test('a file downloads from two peers at the same time and arrives identical', async () => {
  const alice = await createIdentity();
  const original = randomBytes(1_000_000); // 16 pieces
  const shared = await shareBytes(alice, 'holiday.mp4', original, PIECE);
  const files = new Map([[shared.fileId, shared]]);
  const storage = memoryPieces();
  const sentBy = new Set();
  const peers = [honestPeer('alice', files), honestPeer('bob', files)];

  const { manifest } = await download({
    fileId: shared.fileId,
    findPeers: async () => peers,
    storage,
    onEvent: (event) => event.peer && event.type === 'progress' && sentBy.add(event.peer),
  });

  assert.equal(manifest.name, 'holiday.mp4');
  assert.ok(sameBytes(joinPieces(storage, manifest.pieces.length), original));
  assert.deepEqual([...sentBy].sort(), ['alice', 'bob'], 'both peers should send pieces');
  assert.equal(peers[0].stats.sentBytes + peers[1].stats.sentBytes, original.length, 'each seeder counts what it sent');
});

// Keeps only some pieces of a shared file: like a peer that is still downloading it.
const partOf = (shared, keep) => ({ ...shared, pieces: new Map([...shared.pieces].filter(([index]) => keep(index))) });

test('two peers that each have half of a file can together give the whole file', async () => {
  const alice = await createIdentity();
  const original = randomBytes(1_000_000); // 16 pieces
  const shared = await shareBytes(alice, 'movie.mp4', original, PIECE);
  const bob = honestPeer('bob', new Map([[shared.fileId, partOf(shared, (i) => i < 8)]])); // pieces 0-7
  const carol = honestPeer('carol', new Map([[shared.fileId, partOf(shared, (i) => i >= 8)]])); // pieces 8-15
  const storage = memoryPieces();
  const events = [];

  await download({ fileId: shared.fileId, findPeers: async () => [bob, carol], storage, onEvent: (e) => events.push(e) });

  assert.ok(sameBytes(joinPieces(storage, 16), original));
  assert.equal(bob.stats.pieceRequests, 8, 'Bob was only asked for the pieces he has');
  assert.equal(carol.stats.pieceRequests, 8, 'Carol was only asked for the pieces she has');
  assert.ok(events.find((e) => e.type === 'peers').peers.every((p) => p.partial));
  assert.ok(!events.some((e) => e.type === 'peer-banned'));
});

test('a peer that is missing a piece is not banned, and the piece comes from someone else', async () => {
  const alice = await createIdentity();
  const original = randomBytes(500_000); // 8 pieces
  const shared = await shareBytes(alice, 'song.mp3', original, PIECE);
  // Dave says he has every piece, but piece 3 is not there: he answers "missing" for it.
  const dave = honestPeer('dave', new Map([[shared.fileId, partOf(shared, (i) => i !== 3)]]), { claimsAll: true });
  const erin = honestPeer('erin', new Map([[shared.fileId, shared]]));
  let searches = 0;
  const storage = memoryPieces();
  const events = [];

  await download({
    fileId: shared.fileId,
    findPeers: async () => (++searches === 1 ? [dave] : [dave, erin]), // Erin comes online later
    storage,
    rounds: 3,
    retryDelay: 10,
    onEvent: (e) => events.push(e),
  });

  assert.ok(sameBytes(joinPieces(storage, 8), original));
  assert.ok(dave.stats.pieceRequests >= 8, 'Dave was asked for piece 3 too, and said "missing"');
  assert.ok(!events.some((e) => e.type === 'peer-banned' || e.type === 'peer-failed'), 'Dave was not dropped or banned');
});

test('when only half of a file is online, the download waits for the rest', async () => {
  const alice = await createIdentity();
  const original = randomBytes(1_000_000); // 16 pieces
  const shared = await shareBytes(alice, 'lecture.mp4', original, PIECE);
  const half = honestPeer('bob', new Map([[shared.fileId, partOf(shared, (i) => i < 8)]]));
  const full = honestPeer('alice', new Map([[shared.fileId, shared]]));
  let searches = 0;
  const events = [];
  const storage = memoryPieces();

  await download({
    fileId: shared.fileId,
    findPeers: async () => (++searches === 1 ? [half] : [half, full]), // Alice comes online later
    storage,
    rounds: 3,
    retryDelay: 10,
    onEvent: (e) => events.push(e),
  });

  assert.ok(sameBytes(joinPieces(storage, 16), original));
  assert.equal(half.stats.pieceRequests, 8, 'the first half came from Bob');
  assert.equal(full.stats.pieceRequests, 8, 'the rest came from Alice, when she came online');
  assert.match(events.find((e) => e.type === 'waiting').reason, /none of them has the missing pieces/);
});

test('a download waits until someone who has the file comes online', async () => {
  const alice = await createIdentity();
  const original = randomBytes(300_000);
  const shared = await shareBytes(alice, 'notes.pdf', original, PIECE);
  const files = new Map([[shared.fileId, shared]]);
  const storage = memoryPieces();
  const events = [];
  let searches = 0;

  await download({
    fileId: shared.fileId,
    findPeers: async () => (++searches < 3 ? [] : [honestPeer('alice', files)]), // Alice comes online later
    storage,
    rounds: Infinity,
    retryDelay: 10,
    onEvent: (event) => events.push(event),
  });

  assert.equal(searches, 3);
  const waits = events.filter((e) => e.type === 'waiting');
  assert.equal(waits.length, 2);
  assert.match(waits[0].reason, /nobody online has this file/);
  assert.ok(sameBytes(joinPieces(storage, shared.manifest.pieces.length), original));
});

test('a waiting download can be cancelled', async () => {
  const controller = new AbortController();
  const waiting = download({
    fileId: 'a'.repeat(64),
    findPeers: async () => [],
    storage: memoryPieces(),
    rounds: Infinity,
    retryDelay: 50,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 120);
  await assert.rejects(waiting, (err) => err.code === 'cancelled');
});

test('a peer that sends damaged pieces is banned, and the download still works', async () => {
  const alice = await createIdentity();
  const original = randomBytes(500_000);
  const shared = await shareBytes(alice, 'song.mp3', original, PIECE);
  const files = new Map([[shared.fileId, shared]]);
  const mallory = evilPeer('mallory', pretendToBeHonest(shared, (message, reply) => {
    reply({ type: 'piece', index: message.index }, randomBytes(PIECE)); // garbage instead of the real piece
  }));
  const storage = memoryPieces();
  const events = [];

  await download({ fileId: shared.fileId, findPeers: async () => [mallory, honestPeer('alice', files)], storage, onEvent: (e) => events.push(e) });

  assert.ok(sameBytes(joinPieces(storage, shared.manifest.pieces.length), original));
  assert.ok(events.some((e) => e.type === 'peer-banned' && e.peer === 'mallory'), 'mallory should be banned');
});

test('fake and forged manifests are rejected', async () => {
  const alice = await createIdentity();
  const mallory = await createIdentity();
  const { fileId, manifest, signature } = await shareBytes(alice, 'app.exe', randomBytes(200_000), PIECE);
  await checkManifest(manifest, signature, fileId); // the real one is fine

  // Someone changes the manifest: it no longer matches the file ID.
  const changed = { ...manifest, name: 'other.exe' };
  await assert.rejects(checkManifest(changed, signature, fileId), /fake manifest/);

  // Even with the new ID, nobody can fake Alice's signature...
  const changedId = await fileIdOf(changed);
  await assert.rejects(checkManifest(changed, signature, changedId), /forged/);
  // ...not even by signing it with their own key while claiming Alice is the publisher.
  const malloryIdSignature = await sign(mallory.privateKey, fromHex(changedId));
  await assert.rejects(checkManifest(changed, malloryIdSignature, changedId), /forged/);

  // Over the network: a peer that sends a changed manifest is ignored.
  const liar = evilPeer('liar', pretendToBeHonest({ manifest: changed, signature }, () => {}));
  const events = [];
  await assert.rejects(
    download({ fileId, findPeers: async () => [liar], storage: memoryPieces(), onEvent: (e) => events.push(e), ...fast }),
    /sent bad data and were banned/,
  );
  assert.ok(events.some((e) => e.type === 'peer-failed' && /fake manifest/.test(e.reason)));
  assert.match(events.find((e) => e.type === 'waiting').reason, /none of the peers could send this file/);
});

test('a publisher cannot lie about the whole-file fingerprint', async () => {
  // Mallory's manifest has correct piece fingerprints, but claims the SHA-256 of a different
  // (known clean) file, hoping a VirusTotal lookup of that SHA-256 says "clean".
  const mallory = await createIdentity();
  const real = await shareBytes(mallory, 'setup.exe', randomBytes(200_000), PIECE);
  const manifest = { ...real.manifest, fileHash: 'a'.repeat(64) };
  const fileId = await fileIdOf(manifest);
  const signature = await sign(mallory.privateKey, fromHex(fileId));
  const files = new Map([[fileId, { manifest, signature, pieces: real.pieces }]]);

  await assert.rejects(
    download({ fileId, findPeers: async () => [honestPeer('mallory', files)], storage: memoryPieces() }),
    /does not match the publisher's fingerprint/,
  );
});

test('an interrupted download continues where it stopped', async () => {
  const alice = await createIdentity();
  const original = randomBytes(1_000_000); // 16 pieces
  const shared = await shareBytes(alice, 'movie.mkv', original, PIECE);
  const files = new Map([[shared.fileId, shared]]);
  const alreadyHave = new Map([...shared.pieces].filter(([index]) => index < 10)); // pieces 0-9
  const storage = memoryPieces(alreadyHave);
  const peer = honestPeer('alice', files);

  await download({ fileId: shared.fileId, findPeers: async () => [peer], storage });

  assert.equal(peer.stats.pieceRequests, 6, 'only the 6 missing pieces are downloaded');
  assert.ok(sameBytes(joinPieces(storage, 16), original));
});

test('blocked publishers are refused, and missing files are reported', async () => {
  const alice = await createIdentity();
  const shared = await shareBytes(alice, 'tool.zip', randomBytes(100_000), PIECE);
  const files = new Map([[shared.fileId, shared]]);
  await assert.rejects(
    download({
      fileId: shared.fileId,
      findPeers: async () => [honestPeer('alice', files)],
      storage: memoryPieces(),
      isBlockedPublisher: (id) => id === alice.publisherId,
    }),
    /blocked the publisher/,
  );
  await assert.rejects(download({ fileId: shared.fileId, findPeers: async () => [], storage: memoryPieces(), ...fast }), /nobody online has this file/);
});

test('big messages are cut into small fragments and put back together', async () => {
  const [a, b] = transportPair(); // like Chrome: at most 256 KB per data channel message
  const big = randomBytes(5 * 1024 * 1024);
  new Channel(b).on('request', (message, body, reply) => reply({ type: 'data' }, big));
  const { body } = await new Channel(a).request({ type: 'get' });
  assert.ok(sameBytes(body, big));
});

test('a peer that sends a giant message is disconnected', async () => {
  const [a, b] = transportPair();
  const channel = new Channel(a);
  const closed = new Promise((resolve) => channel.on('close', resolve));
  const fragment = new Uint8Array(1 + 64 * 1024); // first byte 0 = "more is coming"... forever
  for (let i = 0; i < 300; i++) b.send(fragment); // about 19 MB in total
  const err = await closed;
  assert.match(err.message, /too big/);
});

test('peers in the same part of the world count as closer', () => {
  const tashkent = { tz: 'Asia/Tashkent', offset: 300 };
  const places = [
    { tz: 'America/New_York', offset: -300 },
    { tz: 'Europe/Berlin', offset: 60 },
    { tz: 'Asia/Tokyo', offset: 540 },
    { tz: 'Asia/Samarkand', offset: 300 },
    tashkent,
  ];
  places.sort((a, b) => regionDistance(tashkent, a) - regionDistance(tashkent, b));
  assert.deepEqual(places.map((p) => p.tz), ['Asia/Tashkent', 'Asia/Samarkand', 'Asia/Tokyo', 'Europe/Berlin', 'America/New_York']);
  assert.equal(describeRegion({ tz: 'America/Argentina/Buenos_Aires', offset: -180 }), 'Buenos Aires, America');
  assert.equal(validRegion({ tz: '../../secret', offset: 0 }), false);
  assert.equal(validRegion({ tz: 'Europe/Berlin', offset: 99999 }), false);
});

test('dangerous file names are cleaned and risky file types are detected', () => {
  assert.equal(safeFileName('..\\..\\Windows\\System32\\evil.dll'), 'evil.dll');
  assert.equal(safeFileName('../../.ssh/authorized_keys'), 'authorized_keys');
  assert.equal(safeFileName('.hidden'), 'hidden');
  assert.equal(safeFileName('CON.txt'), '_CON.txt');
  assert.equal(safeFileName('photo‮gnp.exe'), 'photognp.exe');
  assert.equal(safeFileName('a<b>c:d|e?.mp4'), 'a_b_c_d_e_.mp4');
  assert.equal(safeFileName('movie.mp4                .exe'), 'movie.mp4 .exe');
  assert.equal(safeFileName('..'), 'download');

  assert.equal(fileRisk('holiday.mp4').level, 'low');
  assert.equal(fileRisk('photos.zip').level, 'medium');
  assert.equal(fileRisk('setup.exe').level, 'high');
  assert.match(fileRisk('movie.mp4 .exe').reasons[0], /pretends to be a \.mp4/);
  assert.equal(fileKind('song.MP3'), 'audio');
  assert.equal(fileKind('setup.exe'), 'program');

  // Only real media can be played inside p2pshare. SVG and HTML can contain code, so never.
  assert.equal(mediaType('holiday.MP4'), 'video/mp4');
  assert.equal(mediaType('photo.png'), 'image/png');
  assert.equal(mediaType('drawing.svg'), null);
  assert.equal(mediaType('page.html'), null);
  assert.equal(mediaType('setup.exe'), null);
});

test('p2pshare links are found in any text', () => {
  const id = 'ab'.repeat(32);
  assert.equal(findFileId(linkFor(id)), id);
  assert.equal(findFileId(`Download this: P2PSHARE:${id.toUpperCase()} !`), id);
  assert.equal(findFileId(`https://example.com/f/${id}?from=chat`), id);
  assert.equal(findFileId('no link here'), null);
  assert.equal(findFileId('a'.repeat(128)), null, 'a longer code is not a file ID');
  assert.equal(findFileId(undefined), null);
});
