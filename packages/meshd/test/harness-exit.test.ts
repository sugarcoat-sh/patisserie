import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, test, vi } from 'vitest'

import { AntigravityHarness } from '../src/harness/antigravity'
import { CodexHarness } from '../src/harness/codex/codex'
import type { HarnessAdapter, HarnessEvent } from '../src/harness/harness'
import type { Installer } from '../src/harness/installer'
import { JsonlProcess } from '../src/harness/jsonl-process'
import { PiHarness } from '../src/harness/pi'

/*
 * However far a harness got with starting, its process goes with its session: one left behind keeps
 * its memory, and whatever it holds open, for as long as the node runs
 */

/** A stand-in that says where it runs, and stays until it's ended. `answer` is what it makes of each request */
const standIn = (answer: string) => [process.execPath, '-e', `
  require('node:fs').writeFileSync(process.env.PID_FILE, String(process.pid))
  setInterval(() => {}, 1000)
  const send = (message) => console.log(JSON.stringify(message))
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => { const { id, method, type } = JSON.parse(line); ${answer} })
`, '--']
const dir = () => mkdtempSync(join(tmpdir(), 'harness-exit-'))
const installer = (command: Promise<string[]>) => ({ has: () => true, command: () => command }) as unknown as Installer

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const started = async (pidFile: string) => {
  await vi.waitFor(() => expect(existsSync(pidFile) && readFileSync(pidFile, 'utf8')).toBeTruthy(), { timeout: 10_000 })
  return Number(readFileSync(pidFile, 'utf8'))
}
const gone = (pid: number) => vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 10_000 })

const left: number[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const pid of left.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL')
})

const codex = (command: Promise<string[]>) => new CodexHarness(installer(command))
const pi = (command: Promise<string[]>) => new PiHarness(installer(command), join(dir(), 'sessions'))
const antigravity = (command: string[]) => new AntigravityHarness(installer(Promise.resolve(command)), { signsInHere: true, command })

function start(harness: HarnessAdapter) {
  const cwd = dir()
  const pidFile = join(cwd, 'pid')
  return { pidFile, session: harness.start({ cwd, approval: 'auto', env: { PID_FILE: pidFile }, context: '' }) }
}

test.each([
  ['Codex', () => codex(Promise.resolve(standIn(`if (method === 'initialize') send({ id, result: {} }); else if (id) send({ id, error: { message: 'No such conversation' } })`)))],
  ['Antigravity', () => antigravity(standIn(`if (method === 'initialize') send({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } }); else if (id) send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'No such conversation' } })`))],
])('%s that starts but can’t open the conversation is ended, and the turn says why', async (_, harness) => {
  const { pidFile, session } = start(harness())
  const pid = await started(pidFile)
  left.push(pid)
  const events: HarnessEvent[] = []
  for await (const event of session.events) events.push(event)
  expect(events.at(-1)).toMatchObject({ type: 'turn.ended', status: 'failed', error: expect.stringContaining('No such conversation') })
  await gone(pid)
})

test.each([
  ['Codex', () => codex(Promise.resolve(standIn('')))],
  ['pi', () => pi(Promise.resolve(standIn('')))],
  ['Antigravity', () => antigravity(standIn(''))],
])('%s that never answers is ended when its session is closed', async (_, harness) => {
  const { pidFile, session } = start(harness())
  const pid = await started(pidFile)
  left.push(pid)
  session.close()
  await gone(pid)
})

test.each([['Codex', codex], ['pi', pi]])('%s whose session is closed before its command is known doesn’t stay', async (_, harness) => {
  let found!: (command: string[]) => void
  const { pidFile, session } = start(harness(new Promise((resolve) => (found = resolve))))
  session.close()
  // Being installed until now: it's ended as it starts, perhaps before it can say where it runs
  found(standIn(''))
  for await (const _event of session.events) { /* until it's over */ }
  if (existsSync(pidFile) && readFileSync(pidFile, 'utf8')) await gone(Number(readFileSync(pidFile, 'utf8')))
})

test('one that ignores being asked to stop is ended outright a few seconds later', async () => {
  const pidFile = join(dir(), 'pid')
  const child = new JsonlProcess([process.execPath, '-e', `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); require('node:fs').writeFileSync(process.env.PID_FILE, String(process.pid))`], { cwd: '/', env: { ...process.env, PID_FILE: pidFile } })
  const pid = await started(pidFile)
  left.push(pid)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  child.kill()
  vi.advanceTimersByTime(4_000)
  expect(alive(pid)).toBe(true)
  vi.advanceTimersByTime(2_000)
  await child.exited
  expect(alive(pid)).toBe(false)
})
