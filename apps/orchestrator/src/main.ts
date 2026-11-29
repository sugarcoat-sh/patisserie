#!/usr/bin/env bun
import Docker from 'dockerode'

import { configFromEnv, startMeshd } from '@agint/meshd'

import { DockerRuntime } from './docker-runtime'

/*
 * An orchestrator is a node that can also start one container per thread. It hosts threads itself
 * too, in its own workspace, so on a laptop it doubles as a general agent for the whole machine.
 * Docker is reached through DOCKER_HOST (ideally a socket proxy), or the local socket.
 */
const runtime = new DockerRuntime({
  docker: new Docker(),
  image: process.env.MESHD_CHILD_IMAGE ?? 'agint/node',
  network: process.env.MESHD_CHILD_NETWORK,
  volumes: process.env.MESHD_CHILD_VOLUMES?.split(',').map((volume) => volume.trim()).filter(Boolean),
})

const config = (() => {
  try {
    return configFromEnv()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
})()

const meshd = await startMeshd(config, { runtime })

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    meshd.stop()
    process.exit(0)
  })
}
