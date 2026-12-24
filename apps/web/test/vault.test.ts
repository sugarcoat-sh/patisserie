import { afterAll, expect, test } from 'vitest'
import { ref } from 'vue'

import { now, RelayPool, sealWithKey, VAULT_TAG, type AgentSetup, type PeerInfo, type SkillFile } from '@patisserie/core'
import { startRelay } from '@patisserie/core/dev-relay'

import type { Connections } from '@/services/connections'
import { Identity } from '@/services/identity'
import { Mesh } from '@/services/mesh'
import type { Server, Servers } from '@/services/servers'
import { Settings } from '@/services/settings'
import { SkillFiles } from '@/services/skill-files'
import { Vault } from '@/services/vault'
import { MemoryStorage } from './memory-storage'

/* Which servers a device pushes its vault to, against a relay in this process and a server that only takes pushes */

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

type Pushed = AgentSetup & { env: Record<string, string>; revision?: number; skillsRevision?: number }

/** A device with its vault, and one server, which takes what's pushed unless it's from before versions */
async function setUp(versions: boolean, { capabilities }: { capabilities?: string[] } = {}) {
  const settings = new Settings({ storage: new MemoryStorage() })
  settings.relays.value = [url]
  const identity = new Identity({ storage: new MemoryStorage(), relays: pool, settings, openRelays: (urls) => new RelayPool(urls) })
  const mesh = new Mesh({ relays: pool, identity })

  const pushes: Pushed[] = []
  const held: Pushed = { env: {}, revision: 0 }
  const info = () => ({ credentials: Object.keys(held.env), ...(versions ? { vaultRevision: held.revision } : {}), ...(capabilities ? { capabilities, skillsRevision: held.skillsRevision ?? 0 } : {}) }) as PeerInfo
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

const SKILL = (body = 'Do it.'): SkillFile[] => [{ path: 'SKILL.md', content: `---\nname: greet\ndescription: Greets people\n---\n${body}\n` }, { path: 'logo.png', content: 'iVD/AA==', base64: true }]
const SERVER = { name: 'docs', transport: { type: 'http' as const, url: 'https://docs.example/mcp' } }
/** What a vault's records on the relay are, by their d-tag */
const skillRecords = async (vault: Vault) => (await Promise.all(vault.skills.value.map((skill) => pool.query({ '#d': [`skill:${skill.id}:0`] })))).flat()

test('a skill reaches servers with its files, and is only written again when they change', async () => {
  const { vault, held, refresh } = await setUp(true, { capabilities: ['mcp', 'skills'] })
  await refresh()
  await vault.saveSkill(SKILL())
  await vault.saveMcpServers([SERVER])
  await waitFor(() => held.skillsRevision === held.revision && held.mcpServers?.length === 1)
  expect(held.skills).toEqual([{ name: 'greet', description: 'Greets people', hash: vault.skills.value[0]!.hash, files: SKILL() }])
  // Its key is the vault's: servers have no use for it
  expect(JSON.stringify(held)).not.toContain(vault.skills.value[0]!.key)
  expect(await skillRecords(vault)).toHaveLength(1)

  const { id } = vault.skills.value[0]!
  await vault.saveSkill(SKILL(), { folders: ['/code'] }, 'greet')
  await vault.updateSkill('greet', { folders: ['/code'], disabled: true })
  expect(vault.skills.value).toMatchObject([{ id, folders: ['/code'], disabled: true }])
  await vault.saveSkill(SKILL('Do it well.'), {}, 'greet')
  expect(vault.skills.value).toHaveLength(1)
  expect(vault.skills.value[0]!.id).not.toBe(id)
  await waitFor(() => held.skills?.[0]?.files?.[0]?.content.includes('well') === true)

  await expect(vault.saveSkill(SKILL())).rejects.toThrow(/already/)
  await expect(vault.saveSkill([{ path: 'SKILL.md', content: 'nothing' }])).rejects.toThrow(/name/)
  await vault.removeSkill('greet')
  expect(vault.skills.value).toEqual([])
})

test('a server from before MCP servers and skills isn’t sent them, and gets them once it’s updated', async () => {
  const capabilities = ['secrets']
  const { vault, held, pushes, refresh } = await setUp(true, { capabilities })
  await refresh()
  await vault.saveSkill(SKILL())
  await waitFor(() => held.revision === vault['revision'].value)
  expect(pushes.every((pushed) => !('skills' in pushed) && !('mcpServers' in pushed))).toBe(true)

  // It updates, keeping the vault it was given, and holds none of them
  capabilities.push('mcp', 'skills')
  delete held.skillsRevision
  pushes.length = 0
  await refresh()
  await waitFor(() => held.skills?.[0]?.files !== undefined)
  await settle()
  expect(pushes).toHaveLength(1)
})

test('another device reads the skills’ files from the relays, and an older app saving the vault doesn’t lose them', async () => {
  const first = await setUp(true)
  await first.vault.save({ TOKEN: 'one' })
  await first.vault.saveSkill(SKILL('x'.repeat(200) + Math.random()))
  await first.vault.saveMcpServers([SERVER])
  const { vault, identity } = first

  // Another device, with nothing of its own but the vault's key and its contents
  const other = new SkillFiles({ relays: pool })
  await other.want(vault.skills.value)
  await waitFor(() => other.complete)
  expect(other.files.value.get(vault.skills.value[0]!.hash)?.[1]).toEqual(SKILL()[1])

  // The older app's: a vault with no word of them
  await identity.unlockAccount(first.words, false)
  await pool.publish(sealWithKey(VAULT_TAG, { env: { TOKEN: 'two' }, secrets: [], files: [] }, identity.accountKey.value!, identity.keys.value!.account, vault['key'].value!, now() + 30))
  await waitFor(() => vault.env.value.TOKEN === 'two')
  expect(vault.skills.value).toHaveLength(1)
  expect(vault.mcpServers.value).toEqual([SERVER])
})

test('a skill whose files a relay has wrong, or not yet, isn’t taken for whole', async () => {
  const { vault } = await setUp(true)
  await vault.saveSkill(SKILL())
  const files = new SkillFiles({ relays: pool, storage: new MemoryStorage() })
  await files.want([{ ...vault.skills.value[0]!, hash: 'another' }])
  await settle()
  expect(files.complete).toBe(false)
  files.clear()
})
