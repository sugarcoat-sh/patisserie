import { existsSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'
import type { Delegation as Grant, DelegatedThread, MeshSync, NewThread, Secret, SpawnedChild, UserInput } from '@patisserie/core'

import { AsyncQueue } from '../src/async-queue'
import type { MeshdConfig } from '../src/config'
import type { Credentials } from '../src/credentials'
import { Delegation, parseSpawnArgs, type DelegationDeps } from '../src/delegation'
import type { HarnessAdapter, HarnessEvent, StartOptions } from '../src/harness/harness'
import { Secrets } from '../src/secrets'
import { Spawner, type ChildSpec, type ContainerRuntime, type SpawnerDeps } from '../src/spawn'
import type { Checkpoints } from '../src/threads/checkpoints'
import { EventLog } from '../src/threads/event-log'
import { Threads } from '../src/threads/threads'

/*
 * Threads with no folder of the user's (`scratch`): nothing of theirs is mounted or worked in. The
 * thread gets an empty folder of its own, to answer questions or to work through linked nodes
 */

const input: UserInput[] = [{ type: 'text', text: 'What’s the weather like on the build box?' }]
const secret = (name: string, folders?: string[]): Secret => ({ name, value: `${name}-value`, ...(folders ? { folders } : {}) })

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
        send: () => events.push({ type: 'turn.ended', status: 'completed' }),
        interrupt: async () => {},
        respond: () => {},
        close: () => events.end(),
      }
    },
  }
  return { adapter, starts }
}

async function node(secrets: Secret[] = []) {
  const dir = await mkdtemp(join(tmpdir(), 'scratch-'))
  const credentials = { env: {}, secrets, generation: 0 } as unknown as Credentials
  const { adapter, starts } = recording()
  const threads = Threads.open({
    log: new EventLog(join(dir, 'meshd.db')),
    checkpoints: { snapshot: async () => undefined, diff: async () => [] } as unknown as Checkpoints,
    harnesses: [adapter],
    credentials,
    node: 'me',
    context: () => 'Base context.',
    scratchDir: join(dir, 'scratch'),
    secrets: new Secrets({ credentials, runDir: dir, scoped: true, cli: 'meshd' }),
  })
  return { dir, threads, starts }
}

describe('a thread with no folder, on the node itself', () => {
  it('works in an empty folder of its own, which goes with the thread', async () => {
    const { dir, threads, starts } = await node()
    const meta = threads.create({ threadId: 't1', cwd: '', scratch: true, harness: 'claude', approval: 'auto', input }, 'phone')
    expect(meta).toMatchObject({ cwd: join(dir, 'scratch', 't1'), scratch: true })
    await vi.waitFor(() => expect(threads.meta('t1')?.lastTurn).toBe('completed'))
    expect(starts[0]?.cwd).toBe(join(dir, 'scratch', 't1'))
    expect(existsSync(join(dir, 'scratch', 't1'))).toBe(true)
    expect(starts[0]?.context).toContain('no project folder')

    threads.delete('t1')
    expect(existsSync(join(dir, 'scratch', 't1'))).toBe(false)
  })

  it('works where it was put when it’s told (a server’s container: its own /workspace)', async () => {
    const { threads } = await node()
    expect(threads.create({ threadId: 't2', cwd: '/tmp', scratch: true, harness: 'claude', approval: 'auto', input }, 'parent'))
      .toMatchObject({ cwd: '/tmp', scratch: true })
  })

  it('refuses an id that isn’t one folder name, and a thread with neither a folder nor scratch', async () => {
    const { threads } = await node()
    expect(() => threads.create({ threadId: '../escape', cwd: '', scratch: true, harness: 'claude', approval: 'auto', input }, 'phone')).toThrow(/letters, digits/)
    expect(() => threads.create({ threadId: 't3', cwd: '', harness: 'claude', approval: 'auto', input }, 'phone')).toThrow(/Pick a folder/)
  })

  it('gets only the vault’s secrets meant for every thread', async () => {
    const { threads, starts } = await node([secret('EVERYWHERE'), secret('APP_ONLY', ['/code/app']), secret('ANY_FOLDER', ['*'])])
    threads.create({ threadId: 't4', cwd: '', scratch: true, harness: 'claude', approval: 'auto', input }, 'phone')
    await vi.waitFor(() => expect(starts).toHaveLength(1))
    expect(starts[0]?.context).toContain('EVERYWHERE')
    expect(starts[0]?.context).not.toContain('APP_ONLY')
    expect(starts[0]?.context).not.toContain('ANY_FOLDER')
  })
})

describe('a thread with no folder, in a container', () => {
  function server({ workspaceFor = false, children = [] as SpawnedChild[], scope = undefined as Grant['scope'] } = {}) {
    const runs: ChildSpec[] = []
    const runtime: ContainerRuntime = {
      isolated: !workspaceFor,
      run: async (spec) => void runs.push(spec),
      stop: async () => {},
      list: async () => children,
      ...(workspaceFor ? { workspaceFor: (folder: string) => folder } : {}),
    }
    const grant: Grant = { type: 'delegation', subject: 'me', role: 'spawner', ...(scope ? { scope } : {}) } as Grant
    const mesh = {
      view: { spawners: new Map([['me', grant]]), nodes: new Map<string, { parent?: string }>([['me', {}], ...children.map((child): [string, { parent?: string }] => [child.node, { parent: 'me' }])]), targetsOf: () => [] },
      publish: async () => {},
      meshKeys: [],
    } as unknown as MeshSync
    const config = { account: 'npub', relays: [], stun: [], tags: [], ssh: false } as unknown as MeshdConfig
    const credentials = { env: {}, secrets: [secret('EVERYWHERE'), secret('APP_ONLY', ['/code/app'])], files: [] } as unknown as Credentials
    const spawner = new Spawner({ me: { pubkey: 'me', secret: new Uint8Array(32) }, config, mesh, credentials, runtime, harnesses: ['claude'], rpc: async () => { throw new Error('no rpc') } } as unknown as SpawnerDeps)
    return { spawner, runs, mesh, config }
  }
  const request: NewThread = { threadId: 'abcdef12-0000', cwd: '', scratch: true, harness: 'claude', approval: 'auto', input }

  it('mounts nothing, and its first thread works in the container’s own /workspace', async () => {
    const { spawner, runs } = server({ scope: { paths: ['/code/*'] } })
    const spawned = await spawner.spawnThread(request)
    expect(spawned).toMatchObject({ scratch: true })
    expect(spawned.folder).toBeUndefined()
    expect(runs[0]?.folder).toBeUndefined()
    expect(JSON.parse(runs[0]!.env.MESHD_BOOT_THREAD!)).toMatchObject({ cwd: '/workspace', scratch: true })
  })

  it('without a container, leaves the child to make its folder', async () => {
    const { spawner, runs } = server({ workspaceFor: true })
    await spawner.spawnThread(request)
    expect(JSON.parse(runs[0]!.env.MESHD_BOOT_THREAD!)).toMatchObject({ cwd: '', scratch: true })
  })

  it('a folder outside the grant is still refused', async () => {
    const { spawner } = server({ scope: { paths: ['/code/*'] } })
    await expect(spawner.spawnThread({ ...request, cwd: '/etc', scratch: false })).rejects.toThrow(/outside/)
  })

  it('gets only the secrets meant for every thread; a child whose folder isn’t known gets none', async () => {
    const { spawner } = server({ children: [{ node: 'scratchy', threadId: 'a', state: 'running', scratch: true }, { node: 'unknown', threadId: 'b', state: 'running' }] })
    expect((await spawner.credentialsFor('scratchy')).secrets.map((item) => item.name)).toEqual(['EVERYWHERE'])
    expect((await spawner.credentialsFor('unknown')).secrets).toEqual([])
  })

  it('the threads it starts have no folder either, unless it names one', async () => {
    const { spawner, mesh, config } = server({ children: [{ node: 'scratchy', threadId: 'a', state: 'running', scratch: true }] })
    const started: NewThread[] = []
    vi.spyOn(spawner, 'spawnThread').mockImplementation(async (thread) => {
      started.push(thread)
      return { node: 'new', threadId: thread.threadId, state: 'starting' }
    })
    const delegation = new Delegation({ me: 'me', config, mesh, spawner, threads: {}, rpc: async () => { throw new Error('no rpc') } } as unknown as DelegationDeps)
    const asked: DelegatedThread = { threadId: 'c', harness: 'claude', approval: 'auto', input }
    await delegation.start(asked, 'scratchy', false)
    await delegation.start({ ...asked, threadId: 'd', cwd: '/code/app' }, 'scratchy', false)
    expect(started[0]).toMatchObject({ cwd: '', scratch: true })
    expect(started[1]).toMatchObject({ cwd: '/code/app' })
    expect(started[1]?.scratch).toBeUndefined()
  })
})

describe('spawn-thread', () => {
  it('takes --no-folder', () => {
    expect(parseSpawnArgs(['--no-folder', 'look', 'around'])).toMatchObject({ noFolder: true, prompt: 'look around' })
  })
})
