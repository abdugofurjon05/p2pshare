// Tests for the tracker (the "phone book" server):  npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTracker } from '../tracker/server.js';
import { randomHex } from '../extension/lib/bytes.js';

let tracker;
let url;
before(async () => {
  tracker = await startTracker({ port: 0, host: '127.0.0.1' });
  url = `ws://127.0.0.1:${tracker.port}`;
});
after(() => tracker.close());

// A small test client that remembers every message it receives.
async function client(tz, offset, { hello = true, server = url } = {}) {
  const ws = new WebSocket(server);
  const inbox = [];
  const waiters = [];
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    inbox.push(message);
    for (const waiter of [...waiters]) if (waiter.match(message)) waiter.resolve(message);
  });
  const closed = new Promise((resolve) => ws.addEventListener('close', (event) => resolve(event)));
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const peerId = randomHex(16);
  const c = {
    peerId,
    ws,
    closed,
    send: (message) => ws.send(JSON.stringify(message)),
    next(match) {
      const found = inbox.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no matching message arrived')), 2000);
        waiters.push({
          match,
          resolve: (message) => {
            clearTimeout(timer);
            resolve(message);
          },
        });
      });
    },
  };
  if (hello) c.send({ type: 'hello', peerId, region: { tz, offset } });
  return c;
}

const FILE = 'f'.repeat(64);

test('find returns the peers that share a file, closest first', async () => {
  const berlin = await client('Europe/Berlin', 60);
  const samarkand = await client('Asia/Samarkand', 300);
  const tashkent = await client('Asia/Tashkent', 300);
  for (const seeder of [berlin, samarkand, tashkent]) seeder.send({ type: 'announce', files: [FILE] });

  const me = await client('Asia/Tashkent', 300);
  await new Promise((resolve) => setTimeout(resolve, 50)); // let the announcements arrive first
  me.send({ type: 'find', rid: 'r1', fileId: FILE });
  const answer = await me.next((m) => m.type === 'peers' && m.rid === 'r1');
  assert.deepEqual(answer.peers.map((p) => p.peerId), [tashkent.peerId, samarkand.peerId, berlin.peerId]);

  // When a peer goes offline, it disappears from the phone book.
  tashkent.ws.close();
  await tashkent.closed;
  await new Promise((resolve) => setTimeout(resolve, 50));
  me.send({ type: 'find', rid: 'r2', fileId: FILE });
  const later = await me.next((m) => m.type === 'peers' && m.rid === 'r2');
  assert.equal(later.peers.some((p) => p.peerId === tashkent.peerId), false);

  for (const c of [berlin, samarkand, me]) c.ws.close();
});

test('signals are passed between peers, so they can connect directly', async () => {
  const alice = await client('Europe/Paris', 60);
  const bob = await client('America/Chicago', -360);
  await new Promise((resolve) => setTimeout(resolve, 50));
  alice.send({ type: 'signal', to: bob.peerId, data: { kind: 'offer', connId: 'abc', sdp: 'v=0...' } });
  const received = await bob.next((m) => m.type === 'signal');
  assert.equal(received.from, alice.peerId);
  assert.deepEqual(received.data, { kind: 'offer', connId: 'abc', sdp: 'v=0...' });

  alice.send({ type: 'signal', to: randomHex(16), data: { kind: 'offer', connId: 'xyz' } });
  const error = await alice.next((m) => m.type === 'error');
  assert.equal(error.code, 'gone');
  alice.ws.close();
  bob.ws.close();
});

test('bad clients are disconnected', async () => {
  // Talking before saying hello.
  const rude = await client('Europe/Rome', 60, { hello: false });
  rude.send({ type: 'find', fileId: FILE });
  assert.equal((await rude.closed).reason, 'say hello first');

  // Using a peer ID that is already online.
  const first = await client('Europe/Rome', 60);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const copycat = await client('Europe/Rome', 60, { hello: false });
  copycat.send({ type: 'hello', peerId: first.peerId, region: { tz: 'Europe/Rome', offset: 60 } });
  assert.equal((await copycat.closed).reason, 'that peer ID is already online');

  // Flooding the tracker with messages.
  for (let i = 0; i < 200; i++) first.send({ type: 'find', fileId: FILE });
  assert.equal((await first.closed).reason, 'too many messages');
});

test('one internet address cannot open too many connections', async () => {
  const small = await startTracker({ port: 0, host: '127.0.0.1', maxPerAddress: 2 });
  const server = `ws://127.0.0.1:${small.port}`;
  try {
    const a = await client('Asia/Tokyo', 540, { server });
    const b = await client('Asia/Tokyo', 540, { server });
    const c = await client('Asia/Tokyo', 540, { server, hello: false });
    assert.equal((await c.closed).reason, 'too many connections from your address');

    // When one connection closes, there is room again.
    a.ws.close();
    await a.closed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const d = await client('Asia/Tokyo', 540, { server });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(d.ws.readyState, WebSocket.OPEN);
    b.ws.close();
    d.ws.close();
  } finally {
    await small.close();
  }
});
