import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'
import { secretsFor, type Envelope, type Secret, type UserInput } from '@patisserie/core'

import { AsyncQueue } from '../src/async-queue'
import type { Credentials } from '../src/credentials'
import type { HarnessAdapter, HarnessEvent, StartOptions } from '../src/harness/harness'
import { Secrets } from '../src/secrets'
import type { Checkpoints } from '../src/threads/checkpoints'
import { EventLog } from '../src/threads/event-log'
import { Threads } from '../src/threads/threads'

/*
 * Secrets reach a thread's agent as files, never in its environment or its log: the vault's for its
 * folder, and those the user gives when the agent asks
 */

const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\r\nb3BlbnNzaC1rZXktdjEAAAAA\r\n-----END OPENSSH PRIVATE KEY-----'

/** Remembers how each harness was started; each turn ends straight away */
function recording() {
  const starts: StartOptions[] = []
  const adapter: HarnessAdapter = {
    id: 'claude',
    supports: { steer: false, approvals: false, resume: false },
    probe: async () => ({ id: 'claude', installed: true, authed: true, models: [], supports: adapter.supports }),
    start: (options) => {
      starts.push(options)
      const events = new AsyncQueue<HarnessEvent>()
      return {
        events,
        resumeToken: undefined,
        send: (_: UserInput[]) => events.push({ type: 'turn.ended', status: 'completed' }),
        interrupt: async () => {},
        respond: () => {},
        close: () => events.end(),
      }
    },
  }
  return { adapter, starts }
}

async function setUp(secrets: Secret[], { scoped = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'secrets-'))
  const credentials = { env: { OPENAI_API_KEY: 'sk-env' }, secrets, generation: 0 } as unknown as Credentials
  const store = new Secrets({ credentials, runDir: dir, scoped, cli: 'meshd' })
  const { adapter, starts } = recording()
  const log = new EventLog(join(dir, 'meshd.db'))
  const threads = Threads.open({
    log,
    checkpoints: { snapshot: async () => undefined, diff: async () => [] } as unknown as Checkpoints,
    harnesses: [adapter],
    credentials,
    node: 'node',
    context: () => 'Base context.',
    secrets: store,
  })
  const create = (threadId: string, cwd: string) =>
    threads.create({ threadId, cwd, harness: 'claude', approval: 'auto', input: [{ type: 'text', text: 'go' }] }, 'user')
  return { dir, threads, log, starts, create, credentials }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

test('A folder pattern covers the folder and everything in it, and nothing beside it', () => {
  const secret = (folders?: string[]): Secret => ({ name: 'S', value: 'v', ...(folders ? { folders } : {}) })
  expect(secretsFor([secret()], '/anywhere')).toHaveLength(1)
  expect(secretsFor([secret(['/code/app'])], '/code/app')).toHaveLength(1)
  expect(secretsFor([secret(['/code/app/'])], '/code/app/web')).toHaveLength(1)
  expect(secretsFor([secret(['/code/app'])], '/code/apple')).toHaveLength(0)
  expect(secretsFor([secret(['/code/*/web'])], '/code/x/web')).toHaveLength(1)
})

test('A thread gets the vault’s secrets for its folder as files, and git gets the SSH key', async ({ onTestFinished }) => {
  vi.stubEnv('GIT_SSH_COMMAND', undefined)
  onTestFinished(() => { vi.unstubAllEnvs() })
  const { starts, create } = await setUp([
    { name: 'GITHUB_TOKEN', value: 'ghp_secret', description: 'GitHub, for gh' },
    { name: 'DEPLOY_KEY', value: KEY, folders: ['/code/app'] },
    { name: 'OTHER', value: 'elsewhere', folders: ['/code/other'] },
  ])
  create('t1', '/code/app')
  await settle()

  const [start] = starts
  const dir = start!.env.MESHD_SECRETS!
  expect(readFileSync(join(dir, 'GITHUB_TOKEN'), 'utf8')).toBe('ghp_secret')
  // ssh wants Unix line endings and a final newline
  expect(readFileSync(join(dir, 'DEPLOY_KEY'), 'utf8')).toBe(`${KEY.replace(/\r\n/g, '\n')}\n`)
  expect(statSync(join(dir, 'DEPLOY_KEY')).mode & 0o777).toBe(0o600)
  expect(existsSync(join(dir, 'OTHER'))).toBe(false)
  expect(start!.env.GIT_SSH_COMMAND).toBe(`ssh -i '${join(dir, 'DEPLOY_KEY')}' -o StrictHostKeyChecking=accept-new`)

  // Named, never shown: no value in its environment or what it's told
  const told = JSON.stringify([start!.env, start!.context])
  expect(told).not.toContain('ghp_secret')
  expect(told).not.toContain('b3BlbnNzaC1rZXk')
  expect(start!.context).toContain('Base context.')
  expect(start!.context).toContain('GITHUB_TOKEN: GitHub, for gh')
  expect(start!.context).toContain('request-secret')
})

test('A server’s container takes every secret its server picked for it, whatever its folder looks like inside', async () => {
  const { starts, create } = await setUp([{ name: 'DEPLOY_KEY', value: KEY, folders: ['/code/app'] }], { scoped: false })
  create('t1', '/workspace')
  await settle()
  expect(existsSync(join(starts[0]!.env.MESHD_SECRETS!, 'DEPLOY_KEY'))).toBe(true)
})

test('The agent asks for a secret: the user is asked once, and the value reaches only the agent’s file', async () => {
  const { threads, log, create } = await setUp([])
  create('t1', '/code/app')
  await settle()

  const asking = threads.requestSecret('t1', 'NPM_TOKEN', 'To publish the package')
  // Asking again before the user answers waits for the same answer
  const again = threads.requestSecret('t1', 'NPM_TOKEN', 'To publish the package')
  const requests = log.since('t1', 0).filter((event) => event.type === 'secret.requested')
  expect(requests).toHaveLength(1)
  const request = requests[0] as Extract<Envelope, { type: 'secret.requested' }>
  expect(request).toMatchObject({ name: 'NPM_TOKEN', reason: 'To publish the package' })
  expect(threads.meta('t1')!.activity).toBe('idle')

  threads.provideSecret('t1', request.requestId, 'npm_value', 'user')
  const path = await asking
  expect(await again).toBe(path)
  expect(readFileSync(path, 'utf8')).toBe('npm_value')
  expect(log.since('t1', 0).at(-1)).toMatchObject({ type: 'secret.resolved', requestId: request.requestId, name: 'NPM_TOKEN', provided: true })
  expect(JSON.stringify(log.since('t1', 0))).not.toContain('npm_value')

  // Answered: a second answer is refused, and asking again gives the file straight away
  expect(() => threads.provideSecret('t1', request.requestId, 'other', 'user')).toThrow('answered already')
  await expect(threads.requestSecret('t1', 'NPM_TOKEN', '')).resolves.toBe(path)
})

test('A declined request tells the agent so; a vault secret needs no asking', async () => {
  const { threads, log, create } = await setUp([{ name: 'GITHUB_TOKEN', value: 'ghp_secret' }])
  create('t1', '/code/app')
  await settle()

  await expect(threads.requestSecret('t1', 'GITHUB_TOKEN', '')).resolves.toMatch(/GITHUB_TOKEN$/)

  const asking = threads.requestSecret('t1', 'PASSWORD', 'sudo')
  const request = log.since('t1', 0).find((event) => event.type === 'secret.requested') as Extract<Envelope, { type: 'secret.requested' }>
  threads.provideSecret('t1', request.requestId, undefined, 'user')
  await expect(asking).rejects.toThrow('declined')
  expect(log.since('t1', 0).at(-1)).toMatchObject({ type: 'secret.resolved', provided: false })

  await expect(threads.requestSecret('t1', '../escape', '')).rejects.toThrow('can’t be a secret’s name')
})

test('New secrets reach a thread’s next turn, through a new harness', async () => {
  const { threads, starts, create, credentials } = await setUp([])
  create('t1', '/code/app')
  await settle()
  credentials.secrets = [{ name: 'LATE', value: 'late_value' }]
  credentials.generation++
  threads.send({ threadId: 't1', turnId: 'turn-2', input: [{ type: 'text', text: 'again' }], by: 'user', basedOn: threads.meta('t1')!.headSeq, mode: 'queue' })
  await settle()
  expect(starts).toHaveLength(2)
  expect(readFileSync(join(starts[1]!.env.MESHD_SECRETS!, 'LATE'), 'utf8')).toBe('late_value')
})

test('Deleting a thread removes its secrets', async () => {
  const { threads, starts, create } = await setUp([{ name: 'GITHUB_TOKEN', value: 'ghp_secret' }])
  create('t1', '/code/app')
  await settle()
  const dir = starts[0]!.env.MESHD_SECRETS!
  expect(existsSync(dir)).toBe(true)
  threads.delete('t1')
  expect(existsSync(dir)).toBe(false)
})
