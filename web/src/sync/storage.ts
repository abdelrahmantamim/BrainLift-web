/**
 * IndexedDB implementation of the storage seam: one database per signed-in
 * user, opened by name, never read across.
 */
import { wrap, type IDBPDatabase } from 'idb';
import { SyncError, type StorageTx, type StoreName, type SyncStorage } from './types';

const DB_VERSION = 1;

export function userDatabaseName(userId: string): string {
  return `brainlift-u-${userId}`;
}

function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { name, code } = error as { name?: string; code?: number };
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || code === 22;
}

export function toStorageError(error: unknown): SyncError {
  if (error instanceof SyncError) return error;
  if (isQuotaError(error)) return new SyncError('storage_full', "Couldn't save — storage is full");
  return new SyncError('storage_failed', "Couldn't save on this device");
}

function upgrade(db: IDBDatabase): void {
  const ensure = (name: StoreName, options?: IDBObjectStoreParameters) => {
    if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, options);
  };
  ensure('entities', { keyPath: 'key' });
  ensure('outbox', { keyPath: 'seq' });
  ensure('conflicts', { keyPath: 'id' });
  ensure('attention', { keyPath: 'opId' });
  ensure('drafts', { keyPath: 'key' });
  ensure('uploads', { keyPath: 'id' });
  // The bytes live apart from the queue entries so listing the queue never loads them.
  ensure('uploadData');
  ensure('meta');
}

function openRaw(name: string, factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(name, DB_VERSION);
    } catch (error) {
      reject(toStorageError(error));
      return;
    }
    request.onupgradeneeded = () => upgrade(request.result);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(toStorageError(request.error));
  });
}

class IdbStorage implements SyncStorage {
  private closed = false;

  constructor(private readonly db: IDBPDatabase) {
    // A newer build of the app in another tab wants to upgrade: let it.
    db.addEventListener('versionchange', () => this.close());
  }

  read<T>(stores: StoreName[], fn: (tx: StorageTx) => Promise<T>): Promise<T> {
    return this.run(stores, 'readonly', fn);
  }

  write<T>(stores: StoreName[], fn: (tx: StorageTx) => Promise<T>): Promise<T> {
    return this.run(stores, 'readwrite', fn);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private async run<T>(stores: StoreName[], mode: IDBTransactionMode, fn: (tx: StorageTx) => Promise<T>): Promise<T> {
    if (this.closed) throw new SyncError('storage_failed', "Couldn't save on this device");
    let tx;
    try {
      tx = this.db.transaction(stores, mode);
    } catch (error) {
      throw toStorageError(error);
    }
    const done = tx.done;
    // The failure is reported through the awaited paths below; this only
    // keeps an aborted transaction from also raising an unhandled rejection.
    done.catch(() => {});
    const queued: Promise<unknown>[] = [];
    const track = (promise: Promise<unknown>) => {
      promise.catch(() => {});
      queued.push(promise);
    };
    const handle: StorageTx = {
      get: <V>(store: StoreName, key: string | number) => tx.objectStore(store).get(key) as Promise<V | undefined>,
      getAll: <V>(store: StoreName) => tx.objectStore(store).getAll() as Promise<V[]>,
      put: (store, value, key) => track(tx.objectStore(store).put!(value, key)),
      delete: (store, key) => track(tx.objectStore(store).delete!(key)),
      clear: (store) => track(tx.objectStore(store).clear!()),
    };
    let result: T;
    try {
      result = await fn(handle);
    } catch (error) {
      try {
        tx.abort();
      } catch {
        /* already finished */
      }
      // A rule the caller enforces inside the transaction (item not found, …)
      // is its own error; anything else is the storage failing.
      throw error instanceof SyncError ? error : toStorageError(tx.error ?? error);
    }
    if (mode === 'readwrite') {
      // Everything is queued: commit now instead of after the browser has
      // answered each request. A write started while the page is going away
      // (reload, tab closed) is otherwise dropped with the page.
      try {
        tx.commit?.();
      } catch {
        /* no longer active or already finished: it commits by itself */
      }
    }
    try {
      await Promise.all(queued);
      await done;
    } catch (error) {
      try {
        tx.abort();
      } catch {
        /* already finished */
      }
      throw toStorageError(tx.error ?? error);
    }
    return result;
  }
}

/**
 * Opens (creating if needed) the database with that name. `factory` exists
 * so tests can give every simulated browser its own IndexedDB.
 */
export async function openIdbStorage(name: string, factory?: IDBFactory): Promise<SyncStorage> {
  const idbFactory = factory ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
  if (!idbFactory) throw new SyncError('storage_failed', 'This browser cannot store data offline');
  const raw = await openRaw(name, idbFactory);
  return new IdbStorage(wrap(raw));
}
