// Fingerprints (SHA-256 hashes) and digital signatures (Ed25519), using the browser's Web Crypto.
import { sha256 } from '../vendor/noble-hashes/sha2.js';
import { toHex, fromHex } from './bytes.js';

/** SHA-256 fingerprint of some bytes, as hex. Change one bit and the fingerprint changes completely. */
export async function sha256Hex(bytes) {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

/**
 * A SHA-256 you can feed piece by piece. Web Crypto can only fingerprint everything at once,
 * which is impossible for a 4 GB video, so this one comes from the audited @noble/hashes library.
 */
export function createSha256() {
  const hash = sha256.create();
  return {
    update(bytes) {
      hash.update(bytes);
      return this;
    },
    hex: () => toHex(hash.digest()),
  };
}

/**
 * Creates your publisher identity: an Ed25519 key pair.
 * The public key (as hex) is your "publisher ID", which everyone may see.
 * The private key signs your files. It is created as "not extractable": the browser will use it
 * for signing, but even this extension's own code can never read it or send it anywhere.
 */
export async function createIdentity() {
  const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', publicKey));
  return { publisherId: toHex(raw), privateKey };
}

export async function sign(privateKey, bytes) {
  return toHex(new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, bytes)));
}

/** True only if `signatureHex` was made for exactly these bytes by the owner of `publisherId`. */
export async function verify(publisherId, signatureHex, bytes) {
  try {
    const key = await crypto.subtle.importKey('raw', fromHex(publisherId), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, fromHex(signatureHex), bytes);
  } catch {
    return false;
  }
}
