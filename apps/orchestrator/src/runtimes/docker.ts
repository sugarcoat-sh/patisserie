import { PassThrough } from 'node:stream'
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

import type Docker from 'dockerode'

import type { Pubkey, SpawnedChild } from '@patisserie/core'
import type { ChildSpec, ContainerRuntime } from '@patisserie/meshd'

import { cli, ImageBuilder } from './cli'
import { childVolume, hostPath, inspectSelf, sharedFolder, type Self } from './docker-self'
import { oldImages, repositoryOf } from './old-images'

export type DockerRuntimeDeps = {
  docker: Docker
  /** The image a thread runs in unless the request names one: any image with meshd in it */
  image: string
  /** Where to build images that aren't there yet (needs the docker CLI) */
  imageContexts?: Record<string, string>
  /**
   * Network for children. Sharing the orchestrator's keeps their WebRTC connections on the bridge;
   * when it runs in a container, that's its own network unless this says otherwise
   */
  network?: string
  /**
   * Named volumes every child shares, as `name:/path`: the harness install cache, and logins that
   * refresh themselves (Codex with a ChatGPT account), so one refresh is seen by all
   */
  volumes?: string[]
  /** Several orchestrators can share a Docker: each sees only the containers it labelled with this */
  owner?: string
}

const LABEL_NODE = 'patisserie.node'
const LABEL_THREAD = 'patisserie.thread'
const LABEL_OWNER = 'patisserie.owner'
/** The host folder it works in */
const LABEL_FOLDER = 'patisserie.folder'
/** It has no host folder (a scratch thread): its /workspace is its own */
const LABEL_SCRATCH = 'patisserie.scratch'

const STATES: Record<string, SpawnedChild['state']> = { created: 'starting', restarting: 'starting', running: 'running' }

/** One Docker container per thread */
export class DockerRuntime implements ContainerRuntime {
  /** Each thread in a container of its own, with its own home folder: it gets the vault's home files */
  public readonly isolated = true
  private readonly deps: DockerRuntimeDeps
  private readonly images: ImageBuilder
  private self?: Promise<Self | null>
  private sharesUsers?: Promise<boolean>

  public constructor(deps: DockerRuntimeDeps) {
    this.deps = deps
    this.images = new ImageBuilder({
      has: (image) => deps.docker.getImage(image).inspect().then(() => true, () => false),
      build: async (image, context) => void await cli('docker', ['build', '-t', image, context], { log: (line) => console.log(`  ${line}`) }),
      contexts: deps.imageContexts ?? {},
      pull: (image) => new Promise((resolve, reject) => {
        deps.docker.pull(image, (error: Error | null, stream: NodeJS.ReadableStream) => {
          if (error) return reject(new Error(`Couldn’t pull ${image}: ${error.message}`))
          deps.docker.modem.followProgress(stream, (failed: Error | null) => (failed ? reject(new Error(`Couldn’t pull ${image}: ${failed.message}`)) : resolve()))
        })
      }),
    })
  }

  public async privateChildren(image = this.deps.image): Promise<boolean> {
    await this.images.ensure(image)
    const info = await this.deps.docker.getImage(image).inspect()
    return info.Config?.Labels?.['patisserie.private-child'] === '1'
  }

  public async exchange(node: Pubkey, offer: string): Promise<string> {
    const [child] = await this.containers({ [LABEL_NODE]: node })
    if (!child || child.State !== 'running') throw new Error('Child is not running')
    const exec = await this.deps.docker.getContainer(child.Id).exec({
      Cmd: ['meshd', 'child-offer', offer], AttachStdout: true, AttachStderr: true,
    })
    const stream = await exec.start({})
    const output = new PassThrough()
    const errors = new PassThrough()
    let answer = ''
    output.setEncoding('utf8').on('data', (chunk) => { answer += chunk })
    errors.resume()
    await new Promise<void>((resolve, reject) => {
      stream.once('end', resolve).once('error', reject)
      this.deps.docker.modem.demuxStream(stream, output, errors)
    })
    if (!answer) throw new Error('Child is not ready')
    return answer.trim()
  }

  public prepareImage(image: string): Promise<void> {
    return this.images.ensure(image)
  }

  public async forgetOldImages(): Promise<string[]> {
    const { docker, image } = this.deps
    const repository = repositoryOf(image)
    if (!repository) return []
    const [images, containers] = await Promise.all([
      docker.listImages({ filters: JSON.stringify({ reference: [repository] }) }),
      // Every one, not just this server's: another may run threads in the same image
      docker.listContainers({ all: true }),
    ])
    const used = new Set(containers.flatMap((container) => [container.Image, container.ImageID]))
    const unused = images.filter(({ Id }) => !used.has(Id)).flatMap(({ RepoTags }) => RepoTags ?? []).filter((tag) => !used.has(tag))
    const removed: string[] = []
    for (const old of oldImages(unused, image)) {
      // Not forced, so Docker has the last word on whether it's in use
      await docker.getImage(old).remove().then(() => removed.push(old), (error: Error) => console.warn(`Couldn’t remove the old thread image ${old}: ${error.message}`))
    }
    return removed
  }

  public async sharedFolder(childPath: string): Promise<string | undefined> {
    this.self ??= inspectSelf(this.deps.docker)
    const self = await this.self
    return sharedFolder(self?.mounts ?? null, this.deps.volumes ?? [], childPath)
  }

  public async run({ node, threadId, folder, image = this.deps.image, env }: ChildSpec): Promise<void> {
    // Bind mounts name host paths. When the orchestrator runs in a container, mount host folders at the same path in it
    if (folder !== undefined && !isAbsolute(folder)) throw new Error(`Thread folders must be absolute paths, not ${folder}`)
    // In a container, the folder and shared volumes as the host names them, and the orchestrator's network
    this.self ??= inspectSelf(this.deps.docker)
    const self = await this.self
    const source = folder === undefined ? undefined : self ? hostPath(self.mounts, folder) : folder
    // Docker would make an empty folder on the host, and the thread would see nothing
    if (folder !== undefined && !source) throw new Error(`${folder} isn’t mounted into this server’s container, so a thread can’t have it: mount the host folder, at the same path is simplest`)
    const volumes = (this.deps.volumes ?? []).map((volume) => (self ? childVolume(self.mounts, volume) : volume))
    await this.images.ensure(image)

    const container = await this.deps.docker.createContainer({
      name: `patisserie-thread-${threadId.slice(0, 8)}-${node.slice(0, 6)}`,
      Image: image,
      // With no host folder, nothing it writes reaches the host, so it stays root in its container
      Env: Object.entries({ ...env, ...(folder === undefined ? {} : await this.runAs(folder)) }).map(([name, value]) => `${name}=${value}`),
      Labels: {
        [LABEL_NODE]: node, [LABEL_THREAD]: threadId,
        ...(folder === undefined ? { [LABEL_SCRATCH]: '1' } : { [LABEL_FOLDER]: folder }),
        ...(this.deps.owner ? { [LABEL_OWNER]: this.deps.owner } : {}),
      },
      HostConfig: {
        // The folder and nothing else from the host: no ~/.ssh, no host secrets. With no folder, its
        // /workspace is the container's own, kept while it's suspended and gone with it
        Binds: [...(source ? [`${source}:/workspace`] : []), ...volumes],
        Tmpfs: { '/run/meshd': 'mode=0700' },
        NetworkMode: this.deps.network ?? self?.network,
        RestartPolicy: { Name: 'unless-stopped' },
      },
    })
    await container.start()
  }

  /**
   * The agent runs as the folder's owner (see thread-user.ts in meshd): in a container root is the
   * host's root, and everything it wrote in the folder came out root's. Not for a root-owned folder,
   * nor when the container's users aren't the host's (see sameUsers)
   */
  private async runAs(folder: string): Promise<Record<string, string>> {
    const owner = await stat(folder).catch(() => undefined)
    if (!owner || owner.uid === 0 || !await this.sameUsers()) return {}
    return { MESHD_RUN_AS: `${owner.uid}:${owner.gid}` }
  }

  /**
   * Whether a user id in a container is the same user on the host. Not under rootless Docker, where
   * the container's root already is the user (and any other id maps to one of theirs that isn't), nor
   * with user namespaces remapped. Not knowing, the container runs as before
   */
  private sameUsers(): Promise<boolean> {
    this.sharesUsers ??= this.deps.docker.info().then(
      (info: { SecurityOptions?: string[] }) => !(info.SecurityOptions ?? []).some((option) => /name=(rootless|userns)/.test(option)),
      () => false,
    )
    return this.sharesUsers
  }

  public async stop(node: Pubkey): Promise<void> {
    for (const { Id } of await this.containers({ [LABEL_NODE]: node })) {
      await this.deps.docker.getContainer(Id).remove({ force: true })
    }
  }

  public async list(): Promise<SpawnedChild[]> {
    return (await this.containers()).map((container) => ({
      node: container.Labels[LABEL_NODE]!,
      threadId: container.Labels[LABEL_THREAD]!,
      state: STATES[container.State] ?? 'exited',
      folder: container.Labels[LABEL_FOLDER],
      ...(container.Labels[LABEL_SCRATCH] ? { scratch: true } : {}),
    }))
  }

  public async suspend(node: Pubkey): Promise<void> {
    for (const { Id, State } of await this.containers({ [LABEL_NODE]: node })) {
      if (State === 'running') await this.deps.docker.getContainer(Id).stop({ t: 10 })
    }
  }

  public async resume(node: Pubkey): Promise<void> {
    for (const { Id, State } of await this.containers({ [LABEL_NODE]: node })) {
      if (State !== 'running') await this.deps.docker.getContainer(Id).start()
    }
  }

  public async suspendAll(): Promise<void> {
    const running = (await this.containers()).filter((container) => container.State === 'running')
    await Promise.allSettled(running.map(({ Id }) => this.deps.docker.getContainer(Id).stop({ t: 5 })))
  }

  public async resumeAll(): Promise<void> {
    const stopped = (await this.containers()).filter((container) => container.State === 'exited' || container.State === 'created')
    await Promise.allSettled(stopped.map(({ Id }) => this.deps.docker.getContainer(Id).start()))
  }

  private containers(labels: Record<string, string> = {}) {
    const owned = this.deps.owner ? { [LABEL_OWNER]: this.deps.owner } : {}
    const label = [LABEL_NODE, ...Object.entries({ ...owned, ...labels }).map(([name, value]) => `${name}=${value}`)]
    return this.deps.docker.listContainers({ all: true, filters: JSON.stringify({ label }) })
  }
}
