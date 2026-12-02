import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, test } from 'vitest'

import type { MeshView, NodeRecord } from '@patisserie/core'

import { SshBridge } from '../src/ssh'

/*
 * The mesh changes in bursts as a node starts (it reads the mesh, then is adopted), and every change
 * syncs the ssh sockets. Two syncs at once both listened on the same socket, and the second's
 * EADDRINUSE, thrown from the server, took meshd down mid-turn.
 */

const dirs: string[] = []
const bridges: SshBridge[] = []
afterEach(async () => {
  bridges.splice(0).forEach((bridge) => bridge.stop())
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const node = (name: string, subject: string) =>
  ({ type: 'node', subject, name, capabilities: ['ssh'], tags: [], sshKey: 'ssh-ed25519 AAAA test' }) as NodeRecord

const view = (targets: NodeRecord[]) => ({ targetsOf: () => targets, sourcesOf: () => [] }) as unknown as MeshView

test('syncs that overlap open each socket once', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'meshd-ssh-'))
  dirs.push(runDir)
  await mkdir(join(runDir, 'peers'))
  const bridge = new SshBridge({ me: 'me', runDir, key: { path: '/dev/null', publicKey: '' }, open: () => new Promise(() => {}) })
  bridges.push(bridge)

  const targets = [node('alpha', 'a'.repeat(64)), node('beta', 'b'.repeat(64))]
  await Promise.all([bridge.sync(view(targets)), bridge.sync(view(targets)), bridge.sync(view(targets))])

  expect(bridge.context()).toContain('alpha.mesh')
})
