// Settings shared by the whole app.
import os from 'node:os';
import path from 'node:path';

export const APP = 'p2pshare';
export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 7001;
export const CHUNK_SIZE = 1024 * 1024; // files are cut into 1 MB pieces ("chunks")
export const MAX_MESSAGE = 16 * 1024 * 1024; // never accept a network message bigger than 16 MB

// Where this computer keeps its keys and its list of shared files.
// On Windows: C:\Users\<you>\AppData\Roaming\p2pshare
export function defaultDataDir() {
  if (process.env.P2PSHARE_HOME) return path.resolve(process.env.P2PSHARE_HOME);
  return path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), APP);
}
