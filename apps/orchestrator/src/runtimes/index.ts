import { existsSync } from 'node:fs'
import { join } from 'node:path'

import Docker from 'dockerode'

import { VERSION, type ContainerRuntime, type MeshdConfig } from '@patisserie/meshd'

import { AppleRuntime } from './apple'
import { dockerSocket, type RuntimeId } from './detect'
import { DockerRuntime } from './docker'
import { HostRuntime } from './host'

export { detectRuntimes, appleCapable, type RuntimeId, type RuntimeStatus } from './detect'
export { AppleRuntime, DockerRuntime, HostRuntime }

const list = (value: string | undefined) => value?.split(',').map((item) => item.trim()).filter(Boolean) ?? []

/**
 * The runtime the environment asks for (MESHD_RUNTIME: docker, the default; apple; or host).
 *   MESHD_CHILD_IMAGE     the image threads run in (patisserie/node). `{version}` in it is this
 *                         release's, so an orchestrator that updated itself starts threads in the
 *                         thread image of its new release
 *   MESHD_IMAGE_CONTEXT   a folder with that image's Dockerfile, to build it if it isn't there
 *   MESHD_CHILD_VOLUMES   named volumes every child shares, comma separated `name:/path`
 *   MESHD_CHILD_NETWORK   Docker only: the children's network
 *   MESHD_RUNTIME_OWNER   tells this orchestrator's containers apart from other orchestrators'
 */
export async function runtimeFromEnv(config: MeshdConfig, meshd: string[], env = process.env): Promise<ContainerRuntime> {
  const id = (env.MESHD_RUNTIME ?? 'docker') as RuntimeId
  const image = childImage(env)
  const imageContexts = env.MESHD_IMAGE_CONTEXT ? { [image]: env.MESHD_IMAGE_CONTEXT } : {}
  const volumes = list(env.MESHD_CHILD_VOLUMES)
  const owner = env.MESHD_RUNTIME_OWNER

  switch (id) {
    case 'docker': {
      const socketPath = await dockerSocket()
      return new DockerRuntime({ docker: new Docker(socketPath ? { socketPath } : undefined), image, imageContexts, network: env.MESHD_CHILD_NETWORK, volumes, owner })
    }
    case 'apple':
      return new AppleRuntime({ image, imageContexts, volumes, owner })
    case 'host':
      return new HostRuntime({ stateDir: config.stateDir, meshd, harnessDir: config.harnessDir })
    default:
      throw new Error(`MESHD_RUNTIME must be docker, apple or host, not ${id}`)
  }
}

/** The image threads run in, for this release or (updating) another */
export function childImage(env = process.env, version = VERSION): string {
  return (env.MESHD_CHILD_IMAGE ?? 'patisserie/node').replaceAll('{version}', version)
}

/** How to run meshd itself: the bundle beside this one, or (in development) its source with tsx */
export function meshdCommand(here: string): string[] {
  const bundled = join(here, 'meshd.mjs')
  const node = process.versions.electron ? ['/usr/bin/env', 'ELECTRON_RUN_AS_NODE=1', process.execPath] : [process.execPath]
  if (existsSync(bundled)) return [...node, bundled]
  return [...node, '--import', 'tsx', join(here, '..', '..', 'meshd', 'src', 'main.ts')]
}
