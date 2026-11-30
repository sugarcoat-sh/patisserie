import { isAbsolute } from 'node:path'

import type Docker from 'dockerode'

import type { Pubkey, SpawnedChild } from '@patisserie/core'
import type { ChildSpec, ContainerRuntime } from '@patisserie/meshd'

import { cli, ImageBuilder } from './cli'

export type DockerRuntimeDeps = {
  docker: Docker
  /** The image a thread runs in unless the request names one: any image with meshd in it */
  image: string
  /** Where to build images that aren't there yet (needs the docker CLI) */
  imageContexts?: Record<string, string>
  /** Network for children. Sharing the orchestrator's keeps their WebRTC connections on the bridge */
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

const STATES: Record<string, SpawnedChild['state']> = { created: 'starting', restarting: 'starting', running: 'running' }

/** One Docker container per thread */
export class DockerRuntime implements ContainerRuntime {
  private readonly deps: DockerRuntimeDeps
  private readonly images: ImageBuilder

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

  public async run({ node, threadId, folder, image = this.deps.image, env }: ChildSpec): Promise<void> {
    // Bind mounts name host paths. When the orchestrator runs in a container, mount host folders at the same path in it
    if (!isAbsolute(folder)) throw new Error(`Thread folders must be absolute paths, not ${folder}`)
    await this.images.ensure(image)

    const container = await this.deps.docker.createContainer({
      name: `patisserie-thread-${threadId.slice(0, 8)}-${node.slice(0, 6)}`,
      Image: image,
      Env: Object.entries(env).map(([name, value]) => `${name}=${value}`),
      Labels: { [LABEL_NODE]: node, [LABEL_THREAD]: threadId, ...(this.deps.owner ? { [LABEL_OWNER]: this.deps.owner } : {}) },
      HostConfig: {
        // The folder and nothing else from the host: no ~/.ssh, no host secrets
        Binds: [`${folder}:/workspace`, ...this.deps.volumes ?? []],
        Tmpfs: { '/run/meshd': 'mode=0700' },
        NetworkMode: this.deps.network,
        RestartPolicy: { Name: 'unless-stopped' },
      },
    })
    await container.start()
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
    }))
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
