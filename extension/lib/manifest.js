// A "manifest" describes one shared file: its name, its size and the fingerprint of every piece.
// The file ID is the fingerprint of the manifest, so nobody can change the manifest (or the file)
// without the ID changing too. The publisher also signs the file ID, which proves who shared it.
import { canonicalJson, encoder, fromHex, isHex } from './bytes.js';
import { sha256Hex, createSha256, sign, verify } from './crypto.js';

export const APP = 'p2pshare';
export const FORMAT = 2;
export const PIECE_SIZE = 1024 * 1024; // files are cut into 1 MB pieces

export const fileIdOf = (manifest) => sha256Hex(encoder.encode(canonicalJson(manifest)));

export const pieceLength = (manifest, index) => Math.min(manifest.pieceSize, manifest.size - index * manifest.pieceSize);

/**
 * Reads a file piece by piece. Every piece is fingerprinted and handed to `onPiece` (to store it).
 * Returns the file ID, the manifest and the publisher's signature.
 */
export async function createManifest(file, name, identity, { pieceSize = PIECE_SIZE, onPiece = async () => {}, onProgress = () => {} } = {}) {
  const pieces = [];
  const wholeFile = createSha256();
  for (let index = 0, offset = 0; offset < file.size; index++, offset += pieceSize) {
    const data = new Uint8Array(await file.slice(offset, offset + pieceSize).arrayBuffer());
    pieces.push(await sha256Hex(data));
    wholeFile.update(data);
    await onPiece(index, data);
    onProgress(Math.min(offset + pieceSize, file.size), file.size);
  }
  const manifest = {
    app: APP,
    format: FORMAT,
    name,
    size: file.size,
    pieceSize,
    pieces,
    fileHash: wholeFile.hex(),
    publisher: identity.publisherId,
  };
  const fileId = await fileIdOf(manifest);
  const signature = await sign(identity.privateKey, fromHex(fileId));
  return { fileId, manifest, signature };
}

/**
 * Checks a manifest that a stranger sent us. Throws if anything is wrong:
 *  1. its fingerprint must equal the file ID we asked for (so the peer cannot swap it)
 *  2. every field must make sense
 *  3. the publisher's signature must be real (so nobody can pretend to be that publisher)
 */
export async function checkManifest(manifest, signature, expectedFileId) {
  const fail = (message) => {
    throw Object.assign(new Error(message), { code: 'bad-manifest' });
  };
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) fail('sent something that is not a manifest');
  if ((await fileIdOf(manifest)) !== expectedFileId) fail('sent a fake manifest (it does not match the file ID)');
  const m = manifest;
  const valid =
    m.app === APP &&
    m.format === FORMAT &&
    typeof m.name === 'string' && m.name.length > 0 && m.name.length <= 255 &&
    Number.isSafeInteger(m.size) && m.size >= 0 &&
    Number.isSafeInteger(m.pieceSize) && m.pieceSize >= 16 * 1024 && m.pieceSize <= 4 * 1024 * 1024 &&
    Array.isArray(m.pieces) && m.pieces.length === Math.ceil(m.size / m.pieceSize) &&
    m.pieces.every((hash) => isHex(hash, 64)) &&
    isHex(m.fileHash, 64) &&
    isHex(m.publisher, 64);
  if (!valid) fail('sent a broken manifest');
  if (!isHex(signature, 128) || !(await verify(m.publisher, signature, fromHex(expectedFileId)))) {
    fail('sent a manifest with a forged publisher signature');
  }
  return manifest;
}
