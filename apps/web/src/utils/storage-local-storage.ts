import { BaseStorage } from "./base-storage";

export class StorageLocalStorage extends BaseStorage {
  public readonly prefix: string;

  public constructor(prefix: string) {
    super();
    this.prefix = prefix;
  }

  public async get(key: string): Promise<any> {
    const fullKey = `${this.prefix}:${key}`;
    const value = localStorage.getItem(fullKey);

    if (StorageLocalStorage.isUndefined(value)) return null;

    return JSON.parse(value);
  }

  public async set(key: string, value: any): Promise<void> {
    const fullKey = `${this.prefix}:${key}`;
    localStorage.setItem(fullKey, JSON.stringify(value));
  }

  public async delete(key: string): Promise<void> {
    const fullKey = `${this.prefix}:${key}`;
    localStorage.removeItem(fullKey);
  }

  public async clear(): Promise<void> {
    localStorage.clear();
  }

  public async has(key: string): Promise<boolean> {
    const fullKey = `${this.prefix}:${key}`;
    return localStorage.getItem(fullKey) !== null;
  }

  public async getOrSet(key: string, setter: () => Promise<any>): Promise<any> {
    const stored = await this.get(key);
    if (!StorageLocalStorage.isUndefined(stored)) return stored;
    
    const result = await setter();
    await this.set(key, result);

    return result;
  }

  static isUndefined(value: any): value is undefined | null {
    return value === undefined || value === null;
  }
}