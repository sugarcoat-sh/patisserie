import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'

import { HostRuntime } from '../src/runtimes/host'

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('a child that can’t start is said to be stopped, and can be removed', async () => {
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const stateDir = mkdtempSync(join(tmpdir(), 'host-runtime-'))
  dirs.push(stateDir)
  const runtime = new HostRuntime({ stateDir, meshd: [join(stateDir, 'no-such-meshd')], harnessDir: stateDir })
  const node = 'a'.repeat(64)

  await runtime.run({ node, threadId: 't1', env: {} })
  // At once, before the failure is even heard of: nothing would ever say it exited
  await runtime.suspendAll()
  await runtime.resumeAll()
  await vi.waitFor(() => expect(warned).toHaveBeenCalledWith(expect.stringMatching(/thread t1 couldn’t start/)))
  await vi.waitFor(async () => expect(await runtime.list()).toEqual([expect.objectContaining({ node, state: 'exited' })]))
  await runtime.stop(node)
  expect(await runtime.list()).toEqual([])
})
