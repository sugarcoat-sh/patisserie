import { BaseStorage } from '../src/utils/base-storage'

/** Storage that lasts as long as the test. It holds JSON, as localStorage does */
export class MemoryStorage extends BaseStorage {
  public readonly data = new Map<string, string>()
  public async get(key: string) { return this.data.has(key) ? JSON.parse(this.data.get(key)!) : null }
  public async set(key: string, value: unknown) { this.data.set(key, JSON.stringify(value)) }
  public async delete(key: string) { this.data.delete(key) }
  public async clear() { this.data.clear() }
  public async has(key: string) { return this.data.has(key) }
  public async keys(prefix: string) { return [...this.data.keys()].filter((key) => key.startsWith(prefix)) }
}

/** The same, refusing what IndexedDB would (Vue's proxies, say) */
export class MemoryDatabase extends MemoryStorage {
  public async set(key: string, value: unknown) { await super.set(key, structuredClone(value)) }
}
