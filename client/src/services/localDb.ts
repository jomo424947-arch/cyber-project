/**
 * Local DB Service (IndexedDB)
 * Offline-first local database for storing operational data locally
 * and queuing mutations when internet is disconnected.
 */

const DB_NAME = 'ccms_local_db';
const DB_VERSION = 1;

export interface SyncQueueItem {
  id: string;
  action: 'create_session' | 'end_session' | 'create_invoice' | 'create_order' | 'update_device';
  entity: string;
  payload: Record<string, unknown>;
  created_at: string;
  status: 'pending' | 'syncing' | 'failed';
}

class LocalDb {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private initDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;

    this.dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;

        // Key-Value stores for local offline cache
        if (!db.objectStoreNames.contains('devices')) {
          db.createObjectStore('devices', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('sessions')) {
          db.createObjectStore('sessions', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('invoices')) {
          db.createObjectStore('invoices', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('customers')) {
          db.createObjectStore('customers', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('products')) {
          db.createObjectStore('products', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('sync_queue')) {
          const syncStore = db.createObjectStore('sync_queue', { keyPath: 'id' });
          syncStore.createIndex('status', 'status', { unique: false });
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    return this.dbPromise;
  }

  async getAll<T>(storeName: string): Promise<T[]> {
    const db = await this.initDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result as T[]);
      request.onerror = () => reject(request.error);
    });
  }

  async getItem<T>(storeName: string, id: string): Promise<T | null> {
    const db = await this.initDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const request = store.get(id);
      request.onsuccess = () => resolve((request.result as T) || null);
      request.onerror = () => reject(request.error);
    });
  }

  async setItem<T>(storeName: string, item: T): Promise<void> {
    const db = await this.initDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      const request = store.put(item);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * Batch-writes multiple items in a single IndexedDB transaction (optionally clearing first).
   * Avoids opening N sequential readwrite transactions that stall the UI thread.
   */
  async putMany<T>(storeName: string, items: T[], replace = false): Promise<void> {
    const db = await this.initDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      if (replace) {
        store.clear();
      }
      for (const item of items) {
        store.put(item);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  /**
   * Reconciles cached 'active' sessions against the authoritative active list from the server.
   * Removes any stale cached sessions still marked 'active' that are no longer active on the server,
   * while preserving cached ended history and upserting all current active sessions in one transaction.
   */
  async reconcileActiveSessions<T extends { id: string; status?: string }>(activeSessions: T[]): Promise<void> {
    const db = await this.initDb();
    const activeIds = new Set(activeSessions.map((s) => s.id));
    return new Promise((resolve, reject) => {
      const tx = db.transaction('sessions', 'readwrite');
      const store = tx.objectStore('sessions');
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          const val = cursor.value as { id?: string; status?: string };
          if (val?.status === 'active' && val.id && !activeIds.has(val.id)) {
            cursor.delete();
          }
          cursor.continue();
        } else {
          for (const item of activeSessions) {
            store.put(item);
          }
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  /** Marks a cached session as ended so offline fallback never resurrects a closed session. */
  async markSessionEnded(id: string): Promise<void> {
    const db = await this.initDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('sessions', 'readwrite');
      const store = tx.objectStore('sessions');
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const existing = getReq.result;
        if (existing) {
          store.put({ ...existing, status: 'ended' });
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  async deleteItem(storeName: string, id: string): Promise<void> {
    const db = await this.initDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      const request = store.delete(id);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }

  async clearStore(storeName: string): Promise<void> {
    const db = await this.initDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      const request = store.clear();
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }

  async clearAllStores(): Promise<void> {
    const stores = ['devices', 'sessions', 'invoices', 'customers', 'products'];
    for (const store of stores) {
      try {
        await this.clearStore(store);
      } catch (err) {
        console.warn(`[localDb] Could not clear store ${store}:`, err);
      }
    }
  }

  async enqueueSync(item: Omit<SyncQueueItem, 'id' | 'created_at' | 'status'>): Promise<SyncQueueItem> {
    const queueItem: SyncQueueItem = {
      ...item,
      id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
      status: 'pending',
    };
    await this.setItem('sync_queue', queueItem);
    return queueItem;
  }

  async getPendingSyncItems(): Promise<SyncQueueItem[]> {
    const all = await this.getAll<SyncQueueItem>('sync_queue');
    return all.filter((i) => i.status === 'pending');
  }
}

export const localDb = new LocalDb();

