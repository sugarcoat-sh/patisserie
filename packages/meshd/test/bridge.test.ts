import { expect, test } from 'vitest'

import { configFromEnv } from '../src'
import { createHandlers, type HandlersDeps } from '../src/handlers'

/* A bridge says who it is, and nothing else: no credentials, no threads, no files */

const deps = (bridge: boolean) => {
  const pushed: unknown[] = []
  const handlers = createHandlers({
    hello: { version: '0', capabilities: ['relay'], grants: () => [] },
    info: async () => ({ name: 'bridge' }),
    credentials: { replace: async (env: unknown) => void pushed.push(env) },
    threads: { list: () => [] },
    bridge,
  } as unknown as HandlersDeps)
  return { handlers, pushed }
}
const admin = { pubkey: 'a'.repeat(64), admin: true }

test('a bridge answers who it is', async () => {
  const { handlers } = deps(true)
  expect(await handlers['peer.hello']({} as never, admin)).toMatchObject({ capabilities: ['relay'] })
})

test('a bridge takes no credentials and runs no threads, even for an admin', async () => {
  const { handlers, pushed } = deps(true)
  await expect(async () => handlers['creds.push']({ env: { TOKEN: 'secret' } }, admin)).rejects.toThrow(/bridge/)
  await expect(async () => handlers['thread.list']({} as never, admin)).rejects.toThrow(/bridge/)
  expect(pushed).toEqual([])
})

test('any other node still takes them', async () => {
  const { handlers, pushed } = deps(false)
  await handlers['creds.push']({ env: { TOKEN: 'secret' } }, admin)
  expect(pushed).toEqual([{ TOKEN: 'secret' }])
})

test('MESHD_BRIDGE=1 makes a bridge', () => {
  const base = { MESHD_ACCOUNT: 'f'.repeat(64), MESHD_RELAYS: 'ws://localhost:1' }
  expect(configFromEnv({ ...base, MESHD_BRIDGE: '1' }).bridge).toBe(true)
  expect(configFromEnv(base).bridge).toBe(false)
})
