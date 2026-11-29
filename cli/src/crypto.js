// Fingerprints (hashes) and digital signatures, using Node's built-in crypto library.
import crypto from 'node:crypto';
import fs from 'node:fs';

/** SHA-256 fingerprint. Change one bit of the data and the fingerprint changes completely. */
export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const piece of fs.createReadStream(filePath)) hash.update(piece);
  return hash.digest('hex');
}

/** JSON with sorted keys, so the same object always becomes exactly the same text (and the same hash). */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Creates a new Ed25519 key pair.
 * The public key (as hex) is your "publisher ID": everyone may see it.
 * The private key proves files came from you: it must stay secret.
 */
export function generateIdentity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const rawPublicKey = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  return {
    publisherId: rawPublicKey.toString('hex'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

export function sign(text, privateKeyPem) {
  return crypto.sign(null, Buffer.from(text), privateKeyPem).toString('hex');
}

/** True only if `signatureHex` was made for exactly this text by the owner of `publisherId`. */
export function verifySignature(text, signatureHex, publisherId) {
  try {
    const publicKey = crypto.createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publisherId, 'hex').toString('base64url') },
      format: 'jwk',
    });
    return crypto.verify(null, Buffer.from(text), publicKey, Buffer.from(signatureHex, 'hex'));
  } catch {
    return false;
  }
}
