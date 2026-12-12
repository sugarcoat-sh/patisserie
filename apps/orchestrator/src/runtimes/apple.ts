import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import type { Pubkey, SpawnedChild } from '@patisserie/core'
import type { ChildSpec, ContainerRuntime } from '@patisserie/meshd'

import { cli, ImageBuilder } from './cli'
import { sharedFolder } from './docker-self'

export type AppleRuntimeDeps = {
  /** The image a thread runs in unless the request names one */
  image: string
  /** Where to build images that aren't there yet */
  imageContexts?: Record<string, string>
  /** Named volumes every child shares, as `name:/path` (see DockerRuntimeDeps) */
  volumes?: string[]
  /** Each orchestrator sees only the containers it labelled with this */
  owner?: string
  /** The CLI, if not `container` on the PATH */
  command?: string
}

const LABEL_NODE = 'patisserie.node'
const LABEL_THREAD = 'patisserie.thread'
const LABEL_OWNER = 'patisserie.owner'
/** The host folder it works in */
const LABEL_FOLDER = 'patisserie.folder'
/** It has no host folder (a scratch thread): its /workspace is its own */
const LABEL_SCRATCH = 'patisserie.scratch'

/** What `container list --format json` says about one container (only the parts used here) */
type Listed = {
  /** `{ state: 'running' | 'stopped' | … }`; a plain string in some versions */
  status?: string | { state?: string }
  configuration?: { id?: string; labels?: Record<string, string> }
}

/**
 * One container per thread with Apple's containers (macOS 26 on Apple silicon): each container is
 * a small VM of its own, driven through the `container` CLI.
 */
export class AppleRuntime implements ContainerRuntime {
  /** Each thread in a container of its own, with its own home folder: it gets the vault's home files */
  public readonly isolated = true
  private readonly deps: AppleRuntimeDeps
  private readonly images: ImageBuilder
  private readonly command: string
  private ready: Promise<void> | null = null

  public constructor(deps: AppleRuntimeDeps) {
    this.deps = deps
    this.command = deps.command ?? 'container'
    this.images = new ImageBuilder({
      has: (image) => this.cli(['image', 'inspect', image]).then(() => true, () => false),
      build: async (image, context) => void await this.cli(['build', '--tag', image, '--file', join(context, 'Dockerfile'), context], true),
      contexts: deps.imageContexts ?? {},
    })
  }

  public async privateChildren(image = this.deps.image): Promise<boolean> {
    await this.start()
    await this.images.ensure(image)
    const info = await this.cli(['image', 'inspect', image])
    return /"patisserie\.private-child"\s*:\s*"1"/.test(info)
  }

  public async exchange(node: Pubkey, offer: string): Promise<string> {
    const child = (await this.containers()).find((entry) => entry.labels[LABEL_NODE] === node)
    if (!child || child.status !== 'running') throw new Error('Child is not running')
    return (await this.cli(['exec', child.id, 'meshd', 'child-offer', offer])).trim()
  }

  public prepareImage(image: string): Promise<void> {
    return this.images.ensure(image)
  }
  /** It runs on the Mac itself, so a shared volume's folder is the host folder it binds */
  public async sharedFolder(childPath: string): Promise<string | undefined> {
    return sharedFolder(null, this.deps.volumes ?? [], childPath)
  }


  public async run({ node, threadId, folder, image = this.deps.image, env }: ChildSpec): Promise<void> {
    if (folder !== undefined && !isAbsolute(folder)) throw new Error(`Thread folders must be absolute paths, not ${folder}`)
    await this.start()
    await this.images.ensure(image)

    // Secrets go in a file only this user can read, not on the command line where `ps` shows them
    const dir = mkdtempSync(join(tmpdir(), 'patisserie-env-'))
    const envFile = join(dir, 'env')
    writeFileSync(envFile, Object.entries(env).map(([name, value]) => `${name}=${value.replace(/\n/g, '\\n')}`).join('\n') + '\n', { mode: 0o600 })
    try {
      const labels = {
        [LABEL_NODE]: node, [LABEL_THREAD]: threadId,
        ...(folder === undefined ? { [LABEL_SCRATCH]: '1' } : { [LABEL_FOLDER]: folder }),
        ...(this.deps.owner ? { [LABEL_OWNER]: this.deps.owner } : {}),
      }
      await this.cli([
        'run', '--detach',
        '--name', `patisserie-thread-${threadId.slice(0, 8)}-${node.slice(0, 6)}`,
        '--env-file', envFile,
        ...Object.entries(labels).flatMap(([name, value]) => ['--label', `${name}=${value}`]),
        // The folder and nothing else from the host. With no folder, its /workspace is its own
        ...(folder === undefined ? [] : ['--volume', `${folder}:/workspace`]),
        ...(this.deps.volumes ?? []).flatMap((volume) => ['--volume', volume]),
        '--tmpfs', '/run/meshd',
        image,
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  public async stop(node: Pubkey): Promise<void> {
    for (const id of (await this.containers()).filter((c) => c.labels[LABEL_NODE] === node).map((c) => c.id)) {
      await this.cli(['delete', '--force', id])
    }
  }

  public async list(): Promise<SpawnedChild[]> {
    return (await this.containers()).map((container) => ({
      node: container.labels[LABEL_NODE]!,
      threadId: container.labels[LABEL_THREAD]!,
      state: container.status === 'running' ? 'running' : 'exited',
      folder: container.labels[LABEL_FOLDER],
      ...(container.labels[LABEL_SCRATCH] ? { scratch: true } : {}),
    }))
  }

  public async suspend(node: Pubkey): Promise<void> {
    const running = (await this.containers()).filter((c) => c.labels[LABEL_NODE] === node && c.status === 'running')
    if (running.length > 0) await this.cli(['stop', ...running.map((container) => container.id)])
  }

  public async resume(node: Pubkey): Promise<void> {
    await this.start()
    for (const container of (await this.containers()).filter((c) => c.labels[LABEL_NODE] === node && c.status !== 'running')) {
      await this.cli(['start', container.id])
    }
  }

  public async suspendAll(): Promise<void> {
    const running = (await this.containers()).filter((container) => container.status === 'running')
    if (running.length > 0) await this.cli(['stop', ...running.map((container) => container.id)]).catch(() => {})
  }

  public async resumeAll(): Promise<void> {
    await this.start()
    const stopped = (await this.containers()).filter((container) => container.status !== 'running')
    await Promise.allSettled(stopped.map((container) => this.cli(['start', container.id])))
  }

  /** The containers this orchestrator started */
  private async containers(): Promise<{ id: string; status: string; labels: Record<string, string> }[]> {
    const listed = JSON.parse(await this.cli(['list', '--all', '--format', 'json']) || '[]') as Listed[]
    return listed
      .map((entry) => ({
        id: entry.configuration?.id ?? '',
        status: (typeof entry.status === 'string' ? entry.status : entry.status?.state) ?? '',
        labels: entry.configuration?.labels ?? {},
      }))
      .filter((container) => container.id && container.labels[LABEL_NODE] && (!this.deps.owner || container.labels[LABEL_OWNER] === this.deps.owner))
  }

  /** The container service runs in the background; start it if it isn't */
  private start(): Promise<void> {
    this.ready ??= (async () => {
      const running = await this.cli(['system', 'status']).then(() => true, () => false)
      if (!running) await this.cli(['system', 'start', '--enable-kernel-install'])
    })()
    this.ready.catch(() => (this.ready = null))
    return this.ready
  }

  private cli(args: string[], log = false): Promise<string> {
    return cli(this.command, args, log ? { log: (line) => console.log(`  ${line}`) } : {})
  }
}
