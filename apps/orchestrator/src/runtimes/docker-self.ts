/*
 * When the orchestrator itself runs in a Docker container, what thread containers need from it is
 * named in host terms: bind mounts take host paths, and a child reaches the orchestrator over WebRTC
 * only on a network they share. So it looks at its own container: its mounts turn the paths it sees
 * into host paths, and its network is where the children go.
 */
import { readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { posix } from 'node:path'

import type Docker from 'dockerode'

export type Mount = {
  /** Where it is in the orchestrator's container */
  destination: string
  /** What to give a child's bind: the host path, or a named volume's name */
  source: string
}

export type Self = {
  mounts: Mount[]
  /** The orchestrator's network, for its children (none when it shares the host's) */
  network?: string
}

/** This container's ID, if this process runs in one: Docker mounts its files from the container's folder */
function containerId(): string | undefined {
  try {
    return readFileSync('/proc/self/mountinfo', 'utf8').match(/\/containers\/([0-9a-f]{64})\//)?.[1]
  } catch {
    return undefined
  }
}

/** The orchestrator's own container, or null when it runs straight on the host */
export async function inspectSelf(docker: Docker): Promise<Self | null> {
  const id = containerId() ?? hostname()
  let info: Docker.ContainerInspectInfo
  try {
    info = await docker.getContainer(id).inspect()
  } catch {
    return null
  }
  const mounts = info.Mounts.flatMap((mount): Mount[] => {
    const source = mount.Type === 'volume' ? mount.Name : mount.Type === 'bind' ? mount.Source : undefined
    return source ? [{ destination: mount.Destination, source }] : []
  })
  const networks = Object.keys(info.NetworkSettings.Networks ?? {})
  const network = ['host', 'none'].includes(info.HostConfig.NetworkMode ?? '') ? undefined : networks[0]
  return { mounts, network }
}

/** Where a folder the orchestrator sees really is, for a child's bind; null if it's in no mount (it isn't on the host) */
export function hostPath(mounts: Mount[], folder: string): string | null {
  const path = posix.normalize(folder)
  const within = mounts
    .filter((mount) => mount.source.startsWith('/'))
    .filter((mount) => path === mount.destination || path.startsWith(mount.destination.endsWith('/') ? mount.destination : `${mount.destination}/`))
    .sort((a, b) => b.destination.length - a.destination.length)[0]
  if (!within) return null
  return posix.join(within.source, posix.relative(within.destination, path))
}

/**
 * A shared volume (`name:/path`) for children. When the orchestrator has something of its own at
 * that path, children share that instead, so they see the same harness installs and sign-ins.
 */
export function childVolume(mounts: Mount[], volume: string): string {
  const at = volume.indexOf(':')
  const path = volume.slice(at + 1)
  const own = mounts.find((mount) => mount.destination === path)
  return own ? `${own.source}:${path}` : volume
}

/**
 * The folder this orchestrator has that every child has at `childPath`, through one of the volumes it
 * shares with them all (`name:/path`): `childPath` itself when it mounts that volume there too, or,
 * when it runs on the host (`mounts` null), the host folder the volume binds. None when no shared
 * volume is at `childPath`, or when it is one this orchestrator can't reach (a named volume it doesn't
 * mount, as with a container started before the volume was added)
 */
export function sharedFolder(mounts: Mount[] | null, volumes: string[], childPath: string): string | undefined {
  const volume = volumes.find((candidate) => candidate.slice(candidate.indexOf(':') + 1) === childPath)
  if (!volume) return undefined
  if (mounts) return mounts.some((mount) => mount.destination === childPath) ? childPath : undefined
  const source = volume.slice(0, volume.indexOf(':'))
  return posix.isAbsolute(source) ? source : undefined
}
