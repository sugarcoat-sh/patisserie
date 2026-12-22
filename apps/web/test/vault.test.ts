import { afterAll, expect, test } from 'vitest'
import { ref } from 'vue'

import { now, RelayPool, sealWithKey, VAULT_TAG, type PeerInfo } from '@patisserie/core'
import { startRelay } from '@patisserie/core/dev-relay'

import { BaseStorage } from '@/utils/base-storage'
import type { Connections } from '@/services/connections'
import { Identity } from '@/services/identity'
import { Mesh } from '@/services/mesh'
import type { Server, Servers } from '@/services/servers'
import { Settings } from '@/services/settings'
import { Vault } from '@/services/vault'

/* Which servers a device pushes its vault to, against a relay in this process and a server that only takes pushes */

class MemoryStorage extends BaseStorage {
  private readonly values = new Map<string, string>()
  public async get(key: string) { return this.values.has(key) ? JSON.parse(this.values.get(key)!) : null }
  public async set(key: string, value: unknown) { this.values.set(key, JSON.stringify(value)) }
  public async delete(key: string) { this.values.delete(key) }
  public async clear() { this.values.clear() }
  public async has(key: string) { return this.values.has(key) }
}

const relay = await startRelay(0)
const url = `ws://localhost:${relay.port}`
const pool = new RelayPool([url])

afterAll(() => {
  pool.close()
  void relay.stop()
})

const waitFor = async (check: () => boolean, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

type Pushed = { env: Record<string, string>; revision?: number }

/** A device with its vault, and one server, which takes what's pushed unless it's from before versions */
async function setUp(versions: boolean) {
  const settings = new Settings({ storage: new MemoryStorage() })
  settings.relays.value = [url]
  const identity = new Identity({ storage: new MemoryStorage(), relays: pool, settings, openRelays: (urls) => new RelayPool(urls) })
  const mesh = new Mesh({ relays: pool, identity })

  const pushes: Pushed[] = []
  const held: Pushed = { env: {}, revision: 0 }
  const info = () => ({ credentials: Object.keys(held.env), ...(versions ? { vaultRevision: held.revision } : {}) }) as PeerInfo
  const workspaces = ref<Server[]>([])
  const refresh = async () => { workspaces.value = [{ id: 'server', state: 'connected', info: info() } as unknown as Server] }
  const servers = { workspaces, servers: workspaces, refresh } as unknown as Servers
  const connections = { rpc: async () => ({ call: async (_: string, pushed: Pushed) => { pushes.push(pushed); Object.assign(held, pushed) } }) } as unknown as Connections
  const vault = new Vault({ relays: pool, identity, mesh, servers, connections })

  const key = await identity.generateKey()
  await identity.finishSetup(key, true, () => {})
  await waitFor(() => mesh.devices.value.length === 1)
  return { identity, words: key.words, vault, held, pushes, refresh }
}

/** Long enough for a push to have been made, if one was going to be */
const settle = () => new Promise((resolve) => setTimeout(resolve, 100))

test('a server that missed a changed value gets it when it connects', async () => {
  const { vault, held, pushes, refresh } = await setUp(true)
  await vault.save({ TOKEN: 'old' })
  await refresh()
  await waitFor(() => held.env.TOKEN === 'old')
  const before = held.revision!
  expect(before).toBeGreaterThan(0)

  // Away while the value changes, under the same name
  await vault.save({ TOKEN: 'new' })
  Object.assign(held, { env: { TOKEN: 'old' }, revision: before })
  pushes.length = 0
  await refresh()
  await waitFor(() => held.env.TOKEN === 'new')
  expect(held.revision).toBeGreaterThan(before)
  // And only once: it's up to date now
  await settle()
  expect(pushes).toHaveLength(1)
})

test('a server with a newer vault than ours is left as it is', async () => {
  const { vault, held, pushes, refresh } = await setUp(true)
  await vault.save({ TOKEN: 'ours', REMOVED: 'elsewhere' })
  Object.assign(held, { env: { TOKEN: 'theirs' }, revision: Math.floor(Date.now() / 1000) + 60 })
  pushes.length = 0
  await refresh()
  await settle()
  expect(pushes).toEqual([])
})

test('a server from before versions is still asked for by name', async () => {
  const { vault, held, pushes, refresh } = await setUp(false)
  await vault.save({ TOKEN: 'a' })
  await refresh()
  await waitFor(() => held.env.TOKEN === 'a')
  await vault.save({ TOKEN: 'a', OTHER: 'b' })
  Object.assign(held, { env: { TOKEN: 'a' } })
  pushes.length = 0
  await refresh()
  await waitFor(() => held.env.OTHER === 'b')
  await settle()
  expect(pushes).toHaveLength(1)
})

test('what is saved here replaces what a device with its clock ahead saved', async () => {
  const { identity, words, vault, held, refresh } = await setUp(true)
  await vault.save({ TOKEN: 'first' })
  await identity.unlockAccount(words, false)
  const { accountKey, keys } = identity
  await pool.publish(sealWithKey(VAULT_TAG, { env: { TOKEN: 'ahead' } }, accountKey.value!, keys.value!.account, vault['key'].value!, now() + 120))
  await waitFor(() => vault.env.value.TOKEN === 'ahead')

  await vault.save({ TOKEN: 'after' })
  await refresh()
  await waitFor(() => held.env.TOKEN === 'after')
  // The relay sends back what was saved: it's still the one that counts
  await settle()
  expect(vault.env.value.TOKEN).toBe('after')
  expect(held.revision).toBeGreaterThan(now() + 100)
})
