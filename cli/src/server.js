// The "server" half of a peer. It answers other peers:
//   "hello"         are you a p2pshare peer, and which version?
//   "list"          which files do you share?
//   "get-manifest"  send me the description of file X
//   "get-chunk"     send me chunk number N of file X
import net from 'node:net';
import fs from 'node:fs/promises';
import { APP, PROTOCOL_VERSION } from './config.js';
import { Connection } from './protocol.js';
import { readChunk } from './manifest.js';
import { sha256 } from './crypto.js';
import { printable } from './safety.js';

export async function startServer(store, { port, host = '0.0.0.0', maxPeers = 64, log = () => {} }) {
  const connections = new Set();
  const server = net.createServer((socket) => {
    const conn = new Connection(socket);
    connections.add(conn);
    log(`${conn.remote} connected`);
    conn.on('close', (err) => {
      connections.delete(conn);
      log(`${conn.remote} disconnected${err ? ` (${err.message})` : ''}`);
    });
    conn.on('request', async (msg, body, reply) => {
      try {
        const [answer, answerBody] = await answerRequest(store, msg, conn, log);
        reply(answer, answerBody);
      } catch (err) {
        if (!err.public) log(`could not answer ${conn.remote}: ${err.message}`);
        // Only send our own error messages. System errors can contain private paths like C:\Users\<name>\...
        reply({
          type: 'error',
          code: err.public ? err.code : 'unavailable',
          message: err.public ? err.message : 'not available right now',
        });
      }
    });
  });
  server.maxConnections = maxPeers;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  return {
    port: server.address().port,
    stop() {
      for (const conn of connections) conn.close();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function answerRequest(store, msg, conn, log) {
  switch (msg.type) {
    case 'hello':
      return [{ type: 'hello', app: APP, version: PROTOCOL_VERSION }];

    case 'list': {
      const files = Object.entries(store.library()).map(([fileId, { manifest }]) => ({
        fileId,
        name: manifest.name,
        size: manifest.size,
        publisher: manifest.publisher,
      }));
      return [{ type: 'list', files }];
    }

    case 'get-manifest': {
      const { manifest } = sharedFile(store, msg.fileId);
      log(`${conn.remote} is downloading "${printable(manifest.name)}"`);
      return [{ type: 'manifest', manifest }];
    }

    case 'get-chunk': {
      const { path: filePath, manifest } = sharedFile(store, msg.fileId);
      const index = msg.index;
      if (!Number.isInteger(index) || index < 0 || index >= manifest.chunks.length) {
        throw publicError('bad-request', 'there is no chunk with that number');
      }
      const file = await fs.open(filePath, 'r');
      let data;
      try {
        data = await readChunk(file, manifest, index);
      } finally {
        await file.close();
      }
      // Never send data we know is wrong (for example, if the file was edited after it was shared).
      if (sha256(data) !== manifest.chunks[index]) {
        throw publicError('file-changed', 'this file was changed after it was shared');
      }
      return [{ type: 'chunk', index }, data];
    }

    default:
      throw publicError('unknown-request', 'unknown request');
  }
}

// Peers can only ask for files by ID, never by path, so they can never read other files on this PC.
function sharedFile(store, fileId) {
  const entry = typeof fileId === 'string' ? store.getShared(fileId) : null;
  if (!entry) throw publicError('not-found', 'this peer does not share that file');
  return entry;
}

function publicError(code, message) {
  return Object.assign(new Error(message), { code, public: true });
}
