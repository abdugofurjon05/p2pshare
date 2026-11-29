// p2pshare links look like "p2pshare:<file ID>". A file ID is exactly 64 characters of 0-9 and a-f.

export const linkFor = (fileId) => `p2pshare:${fileId}`;

/** Finds a file ID in any text: a p2pshare link, a web address, or the ID alone. null if there is none. */
export function findFileId(text) {
  const match = /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/i.exec(String(text ?? ''));
  return match ? match[0].toLowerCase() : null;
}
