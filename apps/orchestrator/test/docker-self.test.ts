import { expect, test } from 'vitest'

import { childVolume, hostPath, type Mount } from '../src/runtimes/docker-self'

const mounts: Mount[] = [
  { destination: '/root/Media', source: '/mnt/storage/Media' },
  { destination: '/root/Media/Music', source: '/mnt/music' },
  { destination: '/var/lib/meshd', source: 'patisserie' },
  { destination: '/opt/harnesses', source: '/srv/agent/data/harnesses' },
]

test('a folder becomes the host path it is mounted from', () => {
  expect(hostPath(mounts, '/root/Media/Movies/Dune (2021)')).toBe('/mnt/storage/Media/Movies/Dune (2021)')
  expect(hostPath(mounts, '/root/Media')).toBe('/mnt/storage/Media')
  expect(hostPath(mounts, '/root/Media/')).toBe('/mnt/storage/Media')
  // The deepest mount wins
  expect(hostPath(mounts, '/root/Media/Music/a')).toBe('/mnt/music/a')
})

test('a folder in no bind mount has no host path', () => {
  expect(hostPath(mounts, '/root/MediaX')).toBeNull()
  expect(hostPath(mounts, '/workspace')).toBeNull()
  expect(hostPath(mounts, '/root/Media/../etc')).toBeNull()
  // In a named volume: not a host path a bind can take
  expect(hostPath(mounts, '/var/lib/meshd/x')).toBeNull()
})

test('children share what the orchestrator has at a shared volume’s path', () => {
  expect(childVolume(mounts, 'patisserie-harnesses:/opt/harnesses')).toBe('/srv/agent/data/harnesses:/opt/harnesses')
  expect(childVolume(mounts, 'patisserie-codex:/root/.codex')).toBe('patisserie-codex:/root/.codex')
})
