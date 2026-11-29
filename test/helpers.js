// Test helpers: pretend WebRTC data channels and in-memory storage, so the extension's core logic
// can be tested in Node.js without a browser.
import { Channel } from '../extension/lib/channel.js';
import { serve, bitfieldOf } from '../extension/lib/swarm.js';
import { createManifest } from '../extension/lib/manifest.js';

/** Two connected pretend data channels: what one side sends, the other side receives. */
export function transportPair(maxMessage = 256 * 1024) {
  const a = new FakeDataChannel(maxMessage);
  const b = new FakeDataChannel(maxMessage);
  a.other = b;
  b.other = a;
  return [a, b];
}

class FakeDataChannel extends EventTarget {
  binaryType = 'blob';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  readyState = 'open';

  constructor(maxMessage) {
    super();
    this.maxMessage = maxMessage; // like Chrome, refuse messages that are too big
  }

  send(data) {
    if (this.readyState !== 'open') throw new Error('InvalidStateError: the channel is not open');
    if (data.byteLength > this.maxMessage) throw new Error('OperationError: message too big for a data channel');
    const copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    this.bufferedAmount += copy.byteLength;
    setTimeout(() => {
      this.bufferedAmount -= copy.byteLength;
      if (this.bufferedAmount <= this.bufferedAmountLowThreshold) this.dispatchEvent(new Event('bufferedamountlow'));
      if (this.other.readyState === 'open') this.other.dispatchEvent(new MessageEvent('message', { data: copy }));
    }, 0);
  }

  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
    this.other.close();
  }
}

/** Piece storage in memory, with the same functions the extension's real storage has. */
export function memoryPieces(initial = new Map()) {
  const pieces = new Map(initial);
  return {
    pieces,
    hasPiece: async (index) => pieces.has(index),
    putPiece: async (index, data) => void pieces.set(index, data.slice()),
    readPiece: async (index) => pieces.get(index) ?? null,
  };
}

/** Shares some bytes as a file: returns { fileId, manifest, signature, pieces }. */
export async function shareBytes(identity, name, bytes, pieceSize) {
  const pieces = new Map();
  const shared = await createManifest(new Blob([bytes]), name, identity, {
    pieceSize,
    onPiece: async (index, data) => void pieces.set(index, data.slice()),
  });
  return { ...shared, pieces };
}

/**
 * An honest peer that seeds `files` (a Map of fileId -> { manifest, signature, pieces }).
 * If `pieces` holds only some of the pieces, it acts like a peer that is still downloading.
 * claimsAll: it says it has every piece, even when some are missing.
 */
export function honestPeer(id, files, { claimsAll = false } = {}) {
  const stats = { pieceRequests: 0, sentBytes: 0 };
  const library = {
    get: async (fileId) => files.get(fileId) ?? null,
    have: async (fileId) => {
      const { manifest, pieces } = files.get(fileId);
      const count = manifest.pieces.length;
      return claimsAll || pieces.size === count ? null : bitfieldOf(pieces.keys(), count);
    },
    readPiece: async (fileId, index) => files.get(fileId)?.pieces.get(index) ?? null,
    sent: (fileId, bytes) => (stats.sentBytes += bytes),
  };
  return {
    id,
    label: id,
    stats,
    async connect() {
      const [mine, theirs] = transportPair();
      const seeder = new Channel(theirs, { label: `${id} (seeder)` });
      seeder.on('request', (message) => message.type === 'piece' && stats.pieceRequests++);
      serve(seeder, library);
      return new Channel(mine, { label: id });
    },
  };
}

/** A peer controlled by an attacker. It answers every request however `answer` decides. */
export function evilPeer(id, answer) {
  return {
    id,
    label: id,
    async connect() {
      const [mine, theirs] = transportPair();
      new Channel(theirs).on('request', (message, body, reply) => answer(message, reply));
      return new Channel(mine, { label: id });
    },
  };
}

export function randomBytes(length) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
  return bytes;
}

export const sameBytes = (a, b) => Buffer.from(a).equals(Buffer.from(b));
