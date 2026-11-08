import { logger } from '../utils/errorLogger';

// Single-slot IndexedDB store for the File object belonging to the pending job.
// localStorage can only hold strings, so the original File (needed to restore
// the Single File screen after a reload) is kept here instead. Best-effort:
// if the browser refuses (quota pressure, private mode, missing IDB), resume
// degrades to metadata-only instead of failing.
const DB_NAME = 'ai_opensubtitles_pending';
const STORE = 'pending_file';
const KEY = 'pending';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | null> {
  try {
    const db = await openDb();
    try {
      return await new Promise<T | null>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const request = operation(tx.objectStore(STORE));
        request.onsuccess = () => resolve(request.result ?? null);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
      });
    } finally {
      db.close();
    }
  } catch (error) {
    logger.warn('PendingFileStore', 'IndexedDB operation failed (falling back to metadata-only resume)', error);
    return null;
  }
}

export const pendingFileStore = {
  savePendingFile(file: File): Promise<IDBValidKey | null> {
    return withStore('readwrite', store => store.put(file, KEY));
  },

  async getPendingFile(): Promise<File | null> {
    const result = await withStore('readonly', store => store.get(KEY));
    return result instanceof File ? result : null;
  },

  clearPendingFile(): Promise<undefined | null> {
    return withStore('readwrite', store => store.delete(KEY));
  },
};
