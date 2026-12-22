import { mkdir, mkdtemp } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'
import type { Channel, ChannelData, MeshView, NodeRecord } from '@patisserie/core'

import { JsonlProcess } from '../src/harness/jsonl-process'
import { callLocal } from '../src/local'
import { SshBridge } from '../src/ssh'

/*
 * The other end of a pipe going away is ordinary: a harness crashes, an agent's ssh is stopped, a child
 * exits mid-call. Node throws a stream's 'error' when nobody listens, which stopped meshd and every
 * thread in it. Vitest fails a run with an uncaught error, so these need only make it happen
 */

test('writing to a harness that has stopped listening is only its own end', async () => {
  const child = new JsonlProcess(['sh', '-c', 'exec 0<&-; sleep 0.2; echo gone >&2'], { cwd: '/', env: process.env })
  const flood = setInterval(() => child.send({ text: 'x'.repeat(200_000) }), 10)
  expect(await child.exited).toBe('gone')
  clearInterval(flood)
})

test('an ssh stopped mid-output closes its channel, and nothing else', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'meshd-pipes-'))
  await mkdir(join(runDir, 'peers'))
  let end = () => {}
  const channel = {
    label: 'ssh:1', closed: new Promise<void>((resolve) => (end = resolve)), onmessage: null as ((data: ChannelData) => void) | null,
    send: async () => {}, close: vi.fn(() => end()),
  }
  const bridge = new SshBridge({ me: 'me', runDir, key: { path: '/dev/null', publicKey: '' }, open: async () => channel as unknown as Channel })
  const target = { type: 'node', subject: 'a'.repeat(64), name: 'alpha', capabilities: ['ssh'], tags: [], sshKey: 'ssh-ed25519 AAAA test' } as NodeRecord
  await bridge.sync({ targetsOf: () => [target], sourcesOf: () => [] } as unknown as MeshView)

  const ssh = createConnection(join(runDir, 'peers', 'alpha.sock')).on('error', () => {})
  ssh.pause()
  await vi.waitFor(() => expect(channel.onmessage).not.toBeNull())
  // Killed with output it never read: the socket is reset under what's still being written
  const output = setInterval(() => channel.onmessage!(new Uint8Array(100_000)), 1)
  setTimeout(() => ssh.destroy(), 30)
  await vi.waitFor(() => expect(channel.close).toHaveBeenCalled())
  clearInterval(output)
  bridge.stop()
})

test('a local call whose meshd goes away without answering fails, rather than throwing where nobody catches it', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'meshd-pipes-')), 'meshd.sock')
  const server = createServer((socket) => void socket.on('data', () => socket.end()))
  await new Promise<void>((resolve) => server.listen(path, resolve))
  await expect(callLocal(path, 'child-offer', [])).rejects.toThrow(/without answering/)
  server.close()
})
