import { existsSync } from 'node:fs'
import { homedir, release } from 'node:os'
import { join } from 'node:path'

import { cli } from './cli'

export type RuntimeId = 'apple' | 'docker' | 'host'

export type RuntimeStatus = {
  id: RuntimeId
  available: boolean
  /** Why not, when it isn't */
  reason?: string
  /** What's installed, when it is */
  version?: string
}

/** Apple's containers need macOS 26 (Darwin 25) on Apple silicon */
export function appleCapable(): boolean {
  return process.platform === 'darwin' && process.arch === 'arm64' && Number(release().split('.')[0]) >= 25
}

/** Which ways of running threads this machine has */
export async function detectRuntimes(): Promise<RuntimeStatus[]> {
  return Promise.all([detectApple(), detectDocker(), Promise.resolve<RuntimeStatus>({ id: 'host', available: true })])
}

async function detectApple(): Promise<RuntimeStatus> {
  if (process.platform !== 'darwin') return { id: 'apple', available: false, reason: 'Only on macOS' }
  if (!appleCapable()) return { id: 'apple', available: false, reason: 'Needs macOS 26 or later on Apple silicon' }
  try {
    const version = (await cli('container', ['--version'])).trim()
    return { id: 'apple', available: true, version }
  } catch {
    return { id: 'apple', available: false, reason: 'The container tool isn’t installed' }
  }
}

async function detectDocker(): Promise<RuntimeStatus> {
  try {
    const version = (await cli('docker', ['version', '--format', '{{.Server.Version}}'])).trim()
    return { id: 'docker', available: true, version }
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
    return { id: 'docker', available: false, reason: missing ? 'Docker isn’t installed' : 'Docker is installed but not running' }
  }
}

/**
 * Where the Docker daemon listens: DOCKER_HOST, else the current docker context's endpoint, else
 * the usual sockets (Docker Desktop on macOS keeps its own under ~/.docker)
 */
export async function dockerSocket(): Promise<string | undefined> {
  if (process.env.DOCKER_HOST) return undefined
  try {
    const host = (await cli('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])).trim()
    if (host.startsWith('unix://')) return host.slice('unix://'.length)
  } catch {
    // No CLI: guess
  }
  return [join(homedir(), '.docker', 'run', 'docker.sock'), '/var/run/docker.sock'].find((path) => existsSync(path))
}
