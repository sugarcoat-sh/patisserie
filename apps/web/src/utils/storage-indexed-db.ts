import { BaseStorage } from "./base-storage";

/** Key-value storage in IndexedDB, for what's too big for localStorage (thread events) */
export class StorageIndexedDB extends BaseStorage {
  private readonly db: Promise<IDBDatabase>;

  public constructor(name: string) {
    super();
    this.db = new Promise((resolve, reject) => {
      // The app's first name: a database by any other name would be empty, signing everyone out
      const request = indexedDB.open(`agint:${name}`, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('kv');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  public async get(key: string): Promise<any> {
    return (await this.request('readonly', (store) => store.get(key))) ?? null;
  }

  public async set(key: string, value: any): Promise<void> {
    await this.request('readwrite', (store) => store.put(value, key));
  }

  public async delete(key: string): Promise<void> {
    await this.request('readwrite', (store) => store.delete(key));
  }

  public async clear(): Promise<void> {
    await this.request('readwrite', (store) => store.clear());
  }

  public async has(key: string): Promise<boolean> {
    return (await this.request('readonly', (store) => store.count(key))) > 0;
  }

  public async keys(prefix: string): Promise<string[]> {
    return (await this.request('readonly', (store) => store.getAllKeys(IDBKeyRange.bound(prefix, `${prefix}\uffff`)))) as string[];
  }

  private async request<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.db;
    return new Promise((resolve, reject) => {
      const request = run(db.transaction('kv', mode).objectStore('kv'));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
}
