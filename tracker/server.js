#!/usr/bin/env node
// The tracker: a small "phone book" server.
//  - Peers tell it which files they share ("announce").
//  - Peers ask it who shares a file ("find"). It answers with the closest peers first.
//  - It passes connection messages between two peers ("signal"), so their browsers can then
//    connect DIRECTLY to each other with WebRTC.
// File data NEVER goes through the tracker. Anyone can run one: npm run tracker
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { regionDistance, validRegion } from '../extension/lib/region.js';
import { isHex } from '../extension/lib/bytes.js';

const MAX_FILES_PER_PEER = 5000;
const MAX_PEERS_PER_ANSWER = 20;
const MAX_PEERS = 10_000;

/**
 * trustProxy     -> true when the tracker runs behind a hosting service's proxy (then the real
 *                   internet address of each peer is read from the X-Forwarded-For header)
 * maxPerAddress  -> how many connections one internet address may open
 */
export function startTracker({ port = 8080, host = '0.0.0.0', trustProxy = false, maxPerAddress = 20, log = () => {} } = {}) {
  const peers = new Map(); // peerId -> { id, ws, region, files: Set }
  const swarms = new Map(); // fileId -> Set of peerIds that share it
  const perAddress = new Map(); // internet address -> number of open connections

  // A plain web page, so you (or a hosting service) can check that the tracker is running.
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(`p2pshare tracker is running: ${peers.size} peers online, ${swarms.size} files shared.\n`);
  });
  const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

  wss.on('connection', (ws, request) => {
    if (wss.clients.size > MAX_PEERS) return ws.close(1013, 'tracker is full');
    // Protection: one computer cannot open hundreds of connections.
    const address = clientAddress(request, trustProxy);
    if ((perAddress.get(address) ?? 0) >= maxPerAddress) return ws.close(1008, 'too many connections from your address');
    perAddress.set(address, (perAddress.get(address) ?? 0) + 1);

    let me = null;
    let tokens = 100; // protection against floods: about 20 messages per second are allowed
    let lastRefill = Date.now();
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    ws.on('error', () => {});
    ws.on('close', () => {
      const left = perAddress.get(address) - 1;
      if (left > 0) perAddress.set(address, left);
      else perAddress.delete(address);
      if (!me) return;
      setFiles(me, []);
      peers.delete(me.id);
    });
    ws.on('message', (raw, isBinary) => {
      const now = Date.now();
      tokens = Math.min(100, tokens + (now - lastRefill) / 50);
      lastRefill = now;
      if (--tokens < 0) return ws.close(1008, 'too many messages');
      let message;
      try {
        message = isBinary ? null : JSON.parse(raw.toString());
      } catch {
        message = null;
      }
      if (message === null || typeof message !== 'object') return ws.close(1003, 'broken message');

      if (!me) {
        if (message.type !== 'hello' || !isHex(message.peerId, 32) || !validRegion(message.region)) {
          return ws.close(1008, 'say hello first');
        }
        if (peers.has(message.peerId)) return ws.close(1008, 'that peer ID is already online');
        me = { id: message.peerId, ws, region: { tz: message.region.tz, offset: message.region.offset }, files: new Set() };
        peers.set(me.id, me);
        return;
      }
      handle(me, message);
    });
  });

  function handle(peer, message) {
    const rid = typeof message.rid === 'string' && message.rid.length <= 32 ? message.rid : undefined;
    switch (message.type) {
      case 'announce': {
        const files = message.files;
        if (!Array.isArray(files) || files.length > MAX_FILES_PER_PEER || !files.every((id) => isHex(id, 64))) {
          return send(peer.ws, { type: 'error', code: 'bad-request', message: 'bad file list' });
        }
        return setFiles(peer, files);
      }
      case 'find': {
        if (!isHex(message.fileId, 64)) return send(peer.ws, { type: 'error', rid, code: 'bad-request', message: 'bad file ID' });
        // Closest first. A little randomness spreads the work between peers that are equally close.
        const found = [...(swarms.get(message.fileId) ?? [])]
          .filter((id) => id !== peer.id)
          .map((id) => peers.get(id))
          .map((other) => ({ other, distance: regionDistance(peer.region, other.region) + Math.random() * 0.5 }))
          .sort((a, b) => a.distance - b.distance)
          .slice(0, MAX_PEERS_PER_ANSWER)
          .map(({ other }) => ({ peerId: other.id, region: other.region }));
        return send(peer.ws, { type: 'peers', rid, fileId: message.fileId, peers: found });
      }
      case 'signal': {
        const target = isHex(message.to, 32) ? peers.get(message.to) : undefined;
        const data = message.data;
        if (data === null || typeof data !== 'object' || Array.isArray(data)) {
          return send(peer.ws, { type: 'error', code: 'bad-request', message: 'bad signal' });
        }
        if (!target) return send(peer.ws, { type: 'error', code: 'gone', to: message.to, connId: data.connId });
        return send(target.ws, { type: 'signal', from: peer.id, data });
      }
      default:
        return send(peer.ws, { type: 'error', rid, code: 'unknown', message: 'unknown message type' });
    }
  }

  function setFiles(peer, fileIds) {
    for (const fileId of peer.files) {
      const swarm = swarms.get(fileId);
      swarm?.delete(peer.id);
      if (swarm?.size === 0) swarms.delete(fileId);
    }
    peer.files = new Set(fileIds);
    for (const fileId of peer.files) {
      if (!swarms.has(fileId)) swarms.set(fileId, new Set());
      swarms.get(fileId).add(peer.id);
    }
  }

  // Every 30 seconds: drop connections that stopped answering.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30_000);

  // Every 10 minutes: a short line for the server's log (no addresses, nothing private).
  let lastStats = '';
  const statsTimer = setInterval(() => {
    const stats = `${peers.size} peers online, ${swarms.size} files shared`;
    if (stats !== lastStats) log(stats);
    lastStats = stats;
  }, 10 * 60_000);

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      log(`p2pshare tracker listening on port ${server.address().port}`);
      resolve({
        port: server.address().port,
        stats: () => ({ peers: peers.size, files: swarms.size }),
        close() {
          clearInterval(heartbeat);
          clearInterval(statsTimer);
          for (const ws of wss.clients) ws.terminate();
          wss.close();
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

function send(ws, message) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

// The internet address of a peer. Behind a hosting service's proxy, the real address is the LAST
// one in the X-Forwarded-For header (the ones before it could be invented by the peer itself).
function clientAddress(request, trustProxy) {
  if (trustProxy) {
    const forwarded = String(request.headers['x-forwarded-for'] ?? '').split(',').map((part) => part.trim()).filter(Boolean);
    if (forwarded.length) return forwarded.at(-1);
  }
  return request.socket.remoteAddress ?? 'unknown';
}

// Started from the command line: "npm run tracker". Settings come from environment variables:
//   PORT=8080   HOST=0.0.0.0   TRUST_PROXY=1 (on a hosting service)   MAX_CONNECTIONS_PER_ADDRESS=20
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT) || 8080;
  startTracker({
    port,
    host: process.env.HOST || '0.0.0.0',
    trustProxy: process.env.TRUST_PROXY === '1',
    maxPerAddress: Number(process.env.MAX_CONNECTIONS_PER_ADDRESS) || 20,
    log: (message) => console.log(`[${new Date().toISOString()}] ${message}`),
  }).then(
    (tracker) => {
      // Hosting services send SIGTERM before they restart or update the server: stop cleanly.
      const stop = () => tracker.close().then(() => process.exit(0));
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
    },
    (err) => {
      console.error(err.code === 'EADDRINUSE' ? `Port ${port} is already in use. Is a tracker already running?` : err.message);
      process.exitCode = 1;
    },
  );
}
