import { isAbsolute } from 'node:path'

import type Docker from 'dockerode'

import type { Pubkey, SpawnedChild } from '@agint/core'
import type { ChildSpec, ContainerRuntime } from '@agint/meshd'

export type DockerRuntimeDeps = {
  docker: Docker
  /** The image a thread runs in unless the request names one: any image with meshd in it */
  image: string
  /** Network for children. Sharing the orchestrator's keeps their WebRTC connections on the bridge */
  network?: string
  /**
   * Named volumes every child shares, as `name:/path`: the harness install cache, and logins that
   * refresh themselves (Codex with a ChatGPT account), so one refresh is seen by all
   */
  volumes?: string[]
}

const LABEL_NODE = 'agint.node'
const LABEL_THREAD = 'agint.thread'

const STATES: Record<string, SpawnedChild['state']> = { created: 'starting', restarting: 'starting', running: 'running' }

/** One Docker container per thread */
export class DockerRuntime implements ContainerRuntime {
  private readonly deps: DockerRuntimeDeps

  public constructor(deps: DockerRuntimeDeps) {
    this.deps = deps
  }

  public async run({ node, threadId, folder, image, env }: ChildSpec): Promise<void> {
    // Bind mounts name host paths. When the orchestrator runs in a container, mount host folders at the same path in it
    if (!isAbsolute(folder)) throw new Error(`Thread folders must be absolute paths, not ${folder}`)

    const container = await this.deps.docker.createContainer({
      name: `agint-thread-${threadId.slice(0, 8)}-${node.slice(0, 6)}`,
      Image: image ?? this.deps.image,
      Env: Object.entries(env).map(([name, value]) => `${name}=${value}`),
      Labels: { [LABEL_NODE]: node, [LABEL_THREAD]: threadId },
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

  private containers(labels: Record<string, string> = {}) {
    const label = [LABEL_NODE, ...Object.entries(labels).map(([name, value]) => `${name}=${value}`)]
    return this.deps.docker.listContainers({ all: true, filters: JSON.stringify({ label }) })
  }
}
