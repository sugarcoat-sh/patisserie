import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import { dropKeys } from '../src/config'
import { Credentials } from '../src/credentials'

const load = async (dir?: string) => {
  const runDir = dir ?? await mkdtemp(join(tmpdir(), 'credentials-'))
  return { runDir, credentials: await Credentials.load(runDir) }
}
const secret = { name: 'TOKEN', value: 'one' }

test('pushing what a node already has restarts nothing', async () => {
  const { credentials } = await load()
  await credentials.replace({ A: '1', B: '2' }, [secret], [])
  const { env, generation } = credentials
  // Each device pushes the same vault, and a key order means nothing
  await credentials.replace({ B: '2', A: '1' }, [{ ...secret }], [])
  expect(credentials.env).toBe(env)
  expect(credentials.generation).toBe(generation)

  await credentials.replace({ A: '1', B: '2' }, [{ ...secret, value: 'two' }], [])
  expect(credentials.generation).toBe(generation + 1)
})

test('a node remembers which version of the vault it was pushed, across a restart', async () => {
  const { runDir, credentials } = await load()
  expect(credentials.revision).toBe(0)
  await credentials.replace({ A: '1' }, [], [], 100)
  expect((await load(runDir)).credentials.revision).toBe(100)
  // An app from before versions says none: what it pushed is of no known version
  await credentials.replace({ A: '2' }, [], [])
  expect((await load(runDir)).credentials.revision).toBe(0)
})

test('a node’s own keys leave its environment once they’re read, before an agent could see them', () => {
  const env: Record<string, string | undefined> = {
    MESHD_NODE_KEY: 'k', MESHD_SSH_KEY: 's', MESHD_MESH_KEY: 'm', MESHD_BOOT_THREAD: '{}', MESHD_NAME: 'n', ANTHROPIC_API_KEY: 'a',
  }
  dropKeys(env)
  expect(env).toEqual({ MESHD_NAME: 'n', ANTHROPIC_API_KEY: 'a' })
})
