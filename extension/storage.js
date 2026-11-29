// Where the extension keeps its data. Everything stays inside this browser:
//  - IndexedDB (a small database): settings, your identity keys and the list of files
//  - OPFS (the browser's private file system): the file pieces themselves
const DB_NAME = 'p2pshare';

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('kv');
      request.result.createObjectStore('files', { keyPath: 'fileId' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function openStorage() {
  const db = await openDatabase();
  const root = await navigator.storage.getDirectory();
  const piecesRoot = await root.getDirectoryHandle('pieces', { create: true });

  const run = (storeName, mode, action) =>
    new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      const request = action(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error ?? new Error('could not save to the browser storage'));
    });

  const folder = (dir, create = false) => piecesRoot.getDirectoryHandle(dir, { create });
  const removeDir = (dir) => piecesRoot.removeEntry(dir, { recursive: true }).catch(() => {});

  return {
    get: (key) => run('kv', 'readonly', (store) => store.get(key)),
    set: (key, value) => run('kv', 'readwrite', (store) => store.put(value, key)),
    files: () => run('files', 'readonly', (store) => store.getAll()),
    saveFile: (record) => run('files', 'readwrite', (store) => store.put(record)),
    async deleteFile(record) {
      await run('files', 'readwrite', (store) => store.delete(record.fileId));
      await removeDir(record.dir);
    },
    removeDir,

    /** The pieces of one file. Each piece is a small file in the file's own folder. */
    pieces(dir) {
      return {
        async hasPiece(index) {
          try {
            const file = await (await (await folder(dir)).getFileHandle(String(index))).getFile();
            return file.size > 0; // an empty file is a piece whose writing was interrupted
          } catch {
            return false;
          }
        },
        async putPiece(index, data) {
          const handle = await (await folder(dir, true)).getFileHandle(String(index), { create: true });
          const writable = await handle.createWritable();
          await writable.write(data);
          await writable.close(); // the piece only appears when it is completely written
        },
        async readPiece(index) {
          try {
            const file = await (await (await folder(dir)).getFileHandle(String(index))).getFile();
            return new Uint8Array(await file.arrayBuffer());
          } catch {
            return null;
          }
        },
        /** The whole file as one Blob, made from the pieces (nothing is copied into memory). */
        async blob(count, type = '') {
          const parts = [];
          if (count > 0) {
            const directory = await folder(dir);
            for (let index = 0; index < count; index++) parts.push(await (await directory.getFileHandle(String(index))).getFile());
          }
          return new Blob(parts, { type });
        },
      };
    },
  };
}
