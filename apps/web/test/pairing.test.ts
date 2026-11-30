import { afterAll, expect, test } from 'vitest'

import { RelayPool } from '@patisserie/core'

import { BaseStorage } from '@/utils/base-storage'
import { Connections } from '@/services/connections'
import { Identity } from '@/services/identity'
import { Mesh } from '@/services/mesh'
import { Pairing } from '@/services/pairing'
import { Servers } from '@/services/servers'
import { Settings } from '@/services/settings'
import { Vault } from '@/services/vault'
import { startRelay } from '@patisserie/core/dev-relay'

/*
 * Two devices, as the app composes them, against a relay in this process: one creates the account
 * and saves a credential, pairs the other by QR, and later removes it again.
 */

/** Stores JSON, as localStorage does */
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
const pools: RelayPool[] = []

/** The services a device needs for pairing, wired the way services/app.ts wires them */
function device() {
  const settings = new Settings({ storage: new MemoryStorage() })
  settings.relays.value = [url]
  const relays = new RelayPool([url])
  pools.push(relays)
  const identity = new Identity({ storage: new MemoryStorage(), relays, settings, openRelays: (urls) => new RelayPool(urls) })
  const mesh = new Mesh({ relays, identity })
  const connections = new Connections({ relays, identity, mesh })
  const servers = new Servers({ mesh, connections })
  const vault = new Vault({ relays, identity, mesh, servers, connections })
  const pairing = new Pairing({ relays, identity, mesh, vault, settings })
  return { settings, identity, mesh, vault, pairing }
}

const waitFor = async <T>(check: () => T | undefined | false, timeoutMs = 10_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('Timed out')
}

afterAll(() => {
  pools.forEach((pool) => pool.close())
  void relay.stop()
})

test('pair a device by QR, share the vault with it, then remove it', async () => {
  const first = device()
  const key = await first.identity.generateKey()
  await first.identity.finishSetup(key, true, () => {})
  await waitFor(() => first.mesh.devices.value.length === 1)
  await first.vault.save({ CLAUDE_CODE_OAUTH_TOKEN: 'secret' })

  // Pairing takes the account key
  await first.identity.unlockAccount(key.words, false)
  let added = ''
  const invite = first.pairing.createInvite((device) => (added = device.name), (error) => { throw error })

  const second = device()
  await second.identity.pairFromInvite(invite.qrPayload)
  expect(second.identity.signedIn.value).toBe(true)
  await waitFor(() => added)
  await waitFor(() => second.mesh.devices.value.length === 2)
  await waitFor(() => second.vault.env.value.CLAUDE_CODE_OAUTH_TOKEN === 'secret')

  // Removing it moves the mesh and vault to keys it never gets
  const removed = second.identity.keys.value!.device.pubkey
  await first.mesh.removeDevice(removed, first.identity.accountKey.value!)
  await first.vault.rotate()
  await first.vault.save({ CLAUDE_CODE_OAUTH_TOKEN: 'rotated' })
  await waitFor(() => first.mesh.devices.value.length === 1)
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(second.vault.env.value.CLAUDE_CODE_OAUTH_TOKEN).toBe('secret')
}, 30_000)

test('pair a device by swapping codes', async () => {
  const first = device()
  const key = await first.identity.generateKey()
  await first.identity.finishSetup(key, true, () => {})
  await first.identity.unlockAccount(key.words, true)

  const second = device()
  const request = await second.identity.createPairingRequest()
  const { reply } = await first.pairing.replyToRequest(request)
  await second.identity.completePairing(reply)
  expect(second.identity.account.value?.pubkey).toBe(first.identity.account.value!.pubkey)
  await waitFor(() => second.mesh.view.value?.isAdmin(second.identity.keys.value!.device.pubkey))
}, 30_000)
