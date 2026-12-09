import { expect, test } from 'vitest'

import { childVolume, hostPath, sharedFolder, type Mount } from '../src/runtimes/docker-self'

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

test('a folder shared with the children is the orchestrator’s own when it mounts it, or the host’s', () => {
  const volumes = ['patisserie-harnesses:/opt/harnesses', 'patisserie-antigravity:/root/.gemini']
  // In a container that mounts it: the same path
  expect(sharedFolder([...mounts, { destination: '/root/.gemini', source: 'patisserie-antigravity' }], volumes, '/root/.gemini')).toBe('/root/.gemini')
  // In one started before it was added: nothing it could sign in for them
  expect(sharedFolder(mounts, volumes, '/root/.gemini')).toBeUndefined()
  // On the host: the folder bound into the children, but not a named volume it can't reach
  expect(sharedFolder(null, ['/Users/me/Library/patisserie/antigravity:/root/.gemini'], '/root/.gemini')).toBe('/Users/me/Library/patisserie/antigravity')
  expect(sharedFolder(null, volumes, '/root/.gemini')).toBeUndefined()
  // Not shared with them at all
  expect(sharedFolder(null, ['patisserie-harnesses:/opt/harnesses'], '/root/.gemini')).toBeUndefined()
})
