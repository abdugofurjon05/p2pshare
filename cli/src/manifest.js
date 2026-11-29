// A "manifest" describes one shared file: its name, size and the fingerprint of every chunk.
// The publisher signs it. The file ID is the fingerprint of the manifest itself, so nobody can
// change a manifest (or the file) without the ID changing too. Sharing the same file again gives the same ID.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { APP, PROTOCOL_VERSION, CHUNK_SIZE, MAX_MESSAGE } from './config.js';
import { sha256, canonicalJson, sign, verifySignature } from './crypto.js';

export const isHex = (value, length) =>
  typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value);

export const manifestId = (manifest) => sha256(canonicalJson(manifest));

/** Reads a file chunk by chunk, fingerprints every chunk and signs the result. */
export async function createManifest(filePath, identity, { chunkSize = CHUNK_SIZE } = {}) {
  const file = await fs.open(filePath, 'r');
  try {
    const { size } = await file.stat();
    const chunks = [];
    const wholeFile = crypto.createHash('sha256');
    const buffer = Buffer.alloc(chunkSize);
    for (let offset = 0; offset < size; offset += chunkSize) {
      const data = await readExactly(file, buffer, Math.min(chunkSize, size - offset), offset);
      chunks.push(sha256(data));
      wholeFile.update(data);
    }
    const unsigned = {
      app: APP,
      version: PROTOCOL_VERSION,
      name: path.basename(filePath),
      size,
      chunkSize,
      chunks,
      fileHash: wholeFile.digest('hex'),
      publisher: identity.publisherId,
    };
    const manifest = { ...unsigned, signature: sign(canonicalJson(unsigned), identity.privateKey) };
    if (JSON.stringify(manifest).length > MAX_MESSAGE - 1024) throw new Error('this file is too big for version 0.1');
    return { fileId: manifestId(manifest), manifest };
  } finally {
    await file.close();
  }
}

/**
 * Checks a manifest that we got from a stranger. Throws if anything is wrong.
 *  1. Its fingerprint must equal the file ID we asked for (so the peer cannot swap it).
 *  2. Every field must make sense.
 *  3. The publisher's signature must be valid (so nobody can pretend to be that publisher).
 */
export function checkManifest(manifest, expectedFileId) {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('sent something that is not a manifest');
  }
  if (manifestId(manifest) !== expectedFileId) {
    throw new Error('sent a fake manifest (it does not match the file ID)');
  }
  const { signature, ...unsigned } = manifest;
  const m = manifest;
  const valid =
    m.app === APP &&
    m.version === PROTOCOL_VERSION &&
    typeof m.name === 'string' && m.name.length > 0 && m.name.length <= 255 &&
    Number.isSafeInteger(m.size) && m.size >= 0 &&
    Number.isSafeInteger(m.chunkSize) && m.chunkSize >= 16 * 1024 && m.chunkSize <= 8 * 1024 * 1024 &&
    Array.isArray(m.chunks) && m.chunks.length === Math.ceil(m.size / m.chunkSize) &&
    m.chunks.every((hash) => isHex(hash, 64)) &&
    isHex(m.fileHash, 64) &&
    isHex(m.publisher, 64) &&
    isHex(signature, 128);
  if (!valid) throw new Error('sent a broken manifest');
  if (!verifySignature(canonicalJson(unsigned), signature, m.publisher)) {
    throw new Error("sent a manifest with a forged publisher signature");
  }
  return manifest;
}

export async function readChunk(file, manifest, index) {
  const offset = index * manifest.chunkSize;
  const length = Math.min(manifest.chunkSize, manifest.size - offset);
  return readExactly(file, Buffer.alloc(length), length, offset);
}

async function readExactly(file, buffer, length, position) {
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await file.read(buffer, filled, length - filled, position + filled);
    if (bytesRead === 0) throw new Error('the file is shorter than expected (was it changed?)');
    filled += bytesRead;
  }
  return buffer.subarray(0, length);
}
