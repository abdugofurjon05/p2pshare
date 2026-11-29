// Everything this computer remembers, saved as small JSON files in the data folder:
//   identity.json  your publisher keys (keep this file secret!)
//   library.json   the files you share
//   trusted.json   publishers you trust
//   blocked.json   files and publishers you never want
import fs from 'node:fs';
import path from 'node:path';
import { generateIdentity } from './crypto.js';

export class Store {
  #cache = new Map();

  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  identity() {
    let identity = this.#read('identity.json', null);
    if (!identity) {
      identity = { ...generateIdentity(), createdAt: new Date().toISOString() };
      this.#write('identity.json', identity);
    }
    return identity;
  }

  library() {
    return this.#read('library.json', {});
  }

  getShared(fileId) {
    const library = this.library();
    return Object.hasOwn(library, fileId) ? library[fileId] : null;
  }

  addShared(fileId, filePath, manifest) {
    this.#update('library.json', {}, (library) => {
      library[fileId] = { path: filePath, manifest, addedAt: new Date().toISOString() };
    });
  }

  removeShared(fileId) {
    let removed = false;
    this.#update('library.json', {}, (library) => {
      removed = Object.hasOwn(library, fileId);
      delete library[fileId];
    });
    return removed;
  }

  trusted() {
    return this.#read('trusted.json', {});
  }

  trust(publisherId, name) {
    this.#update('trusted.json', {}, (trusted) => {
      trusted[publisherId] = name;
    });
  }

  blocked() {
    const blocked = this.#read('blocked.json', {});
    return { files: blocked.files ?? {}, publishers: blocked.publishers ?? {} };
  }

  /** kind is "files" or "publishers" */
  block(kind, id, reason) {
    this.#update('blocked.json', {}, (blocked) => {
      blocked[kind] = { ...blocked[kind], [id]: reason };
    });
  }

  #path(name) {
    return path.join(this.dir, name);
  }

  // Reads a JSON file, but only from disk when it changed (the server asks for it on every request).
  #read(name, fallback) {
    let stat;
    try {
      stat = fs.statSync(this.#path(name));
    } catch (err) {
      if (err.code === 'ENOENT') return fallback;
      throw err;
    }
    const version = `${stat.mtimeMs}:${stat.size}`;
    const cached = this.#cache.get(name);
    if (cached?.version === version) return cached.value;
    let value;
    try {
      value = JSON.parse(fs.readFileSync(this.#path(name), 'utf8'));
    } catch (err) {
      throw new Error(`${this.#path(name)} is damaged (${err.message})`);
    }
    this.#cache.set(name, { version, value });
    return value;
  }

  #update(name, fallback, change) {
    const value = structuredClone(this.#read(name, fallback));
    change(value);
    this.#write(name, value);
  }

  // Write to a temporary file first, then swap it in, so a crash never leaves a half-written file.
  #write(name, value) {
    const file = this.#path(name);
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(value, null, 2));
    renameWithRetry(temp, file);
    this.#cache.delete(name);
  }
}

function renameWithRetry(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      return fs.renameSync(from, to);
    } catch (err) {
      // On Windows an antivirus or another program can lock a file for a moment.
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * attempt);
    }
  }
}
