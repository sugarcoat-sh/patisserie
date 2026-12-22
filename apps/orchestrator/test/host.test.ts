import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs'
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

test('long logs are cut to their last part, while the child goes on writing them', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'host-runtime-'))
  dirs.push(stateDir)
  const [long, short] = ['a'.repeat(64), 'b'.repeat(64)]
  writeFileSync(join(stateDir, 'children.json'), JSON.stringify([long, short].map((node) => ({ node, threadId: node[0], env: {}, suspended: true }))))
  const log = (node: string) => join(stateDir, 'children', node.slice(0, 16), 'meshd.log')
  for (const node of [long, short]) mkdirSync(join(log(node), '..'), { recursive: true })
  writeFileSync(log(short), 'short\n')
  const child = openSync(log(long), 'a')
  writeSync(child, `${'old\n'.repeat(250_000)}latest\n`)

  const runtime = new HostRuntime({ stateDir, meshd: [], harnessDir: stateDir })
  expect(runtime.trimLogs()).toBe(1_000_007 - 256 * 1024)
  writeSync(child, 'more\n')
  closeSync(child)
  expect(readFileSync(log(long), 'utf8')).toMatch(/^[old\n]+latest\nmore\n$/)
  expect(readFileSync(log(long))).toHaveLength(256 * 1024 + 5)
  expect(readFileSync(log(short), 'utf8')).toBe('short\n')
  expect(runtime.trimLogs()).toBe(5)
})
