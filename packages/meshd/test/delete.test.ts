import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'
import type { Channel, ThreadsMessage, UserInput } from '@patisserie/core'

import { AsyncQueue } from '../src/async-queue'
import type { Credentials } from '../src/credentials'
import type { HarnessAdapter, HarnessEvent } from '../src/harness/harness'
import { Checkpoints } from '../src/threads/checkpoints'
import { EventLog } from '../src/threads/event-log'
import { ThreadFeed } from '../src/threads/feed'
import { Threads } from '../src/threads/threads'

/*
 * Deleting a thread on the node that runs it: its history goes, a record that it was deleted stays,
 * and every device following the node hears of it, now or whenever it next connects
 */

/** Replies "echo: <input>" and ends the turn */
const echo: HarnessAdapter = {
  id: 'claude',
  supports: { steer: false, approvals: false, resume: false },
  probe: async () => ({ id: 'claude', installed: true, authed: true, models: [], supports: echo.supports }),
  start: () => {
    const events = new AsyncQueue<HarnessEvent>()
    return {
      events,
      resumeToken: undefined,
      send: (input: UserInput[]) => {
        const text = `echo: ${input.map((part) => (part.type === 'text' ? part.text : '')).join('')}`
        events.push({ type: 'item.completed', item: { id: crypto.randomUUID(), kind: 'assistant_message', status: 'completed', text } })
        events.push({ type: 'turn.ended', status: 'completed' })
      },
      interrupt: async () => {},
      respond: () => {},
      close: () => events.end(),
    }
  },
}

const channel = () => {
  const sent: ThreadsMessage[] = []
  const made = {
    label: 'threads', onmessage: null, closed: new Promise<void>(() => {}),
    send: async (data: string) => void sent.push(JSON.parse(data)),
    close: () => {},
  }
  return { channel: made as unknown as Channel, sent }
}

async function setUp(checkpoints = { snapshot: async () => undefined, diff: async () => [], forget: async () => {} } as unknown as Checkpoints) {
  const dir = await mkdtemp(join(tmpdir(), 'delete-'))
  const open = () => Threads.open({
    log: new EventLog(join(dir, 'meshd.db')),
    checkpoints,
    harnesses: [echo],
    credentials: { env: {} } as unknown as Credentials,
    node: 'me',
    context: () => '',
    imageDir: join(dir, 'images'),
  })
  return { dir, threads: open(), reopen: open }
}

const request = { threadId: 't1', cwd: '/work', harness: 'claude' as const, approval: 'auto' as const, input: [{ type: 'text' as const, text: 'hi' }] }

test('a deleted thread’s history goes, the record that it was deleted stays, and it can’t come back', async () => {
  const { dir, threads, reopen } = await setUp()
  threads.create(request, 'phone')
  await vi.waitFor(() => expect(threads.meta('t1')?.lastTurn).toBe('completed'))
  mkdirSync(join(dir, 'images', 't1'), { recursive: true })
  writeFileSync(join(dir, 'images', 't1', 'a.png'), '')

  threads.delete('t1')
  expect(threads.has('t1')).toBe(false)
  expect(threads.list()).toEqual([])
  expect(threads.deleted()).toEqual([{ id: 't1', deletedAt: expect.any(Number) }])
  expect(existsSync(join(dir, 'images', 't1'))).toBe(false)
  // Deleting it again is fine; a thread that never was isn't
  expect(() => threads.delete('t1')).not.toThrow()
  expect(() => threads.delete('never')).toThrow(/No thread/)

  // After a restart: still only the record
  const restarted = reopen()
  expect(restarted.list()).toEqual([])
  expect(restarted.deleted().map((deleted) => deleted.id)).toEqual(['t1'])
  expect(new EventLog(join(dir, 'meshd.db')).since('t1', 0)).toEqual([])
  // A retried create doesn't bring it back
  expect(() => restarted.create(request, 'phone')).toThrow(/deleted/)
})

test('a device hears of a deletion as it happens, and one that connects later is told it was deleted', async () => {
  const { threads } = await setUp()
  threads.create(request, 'phone')
  await vi.waitFor(() => expect(threads.meta('t1')?.lastTurn).toBe('completed'))
  const feed = new ThreadFeed('me', threads)
  const watching = channel()
  feed.serve(watching.channel)

  threads.delete('t1')
  expect(watching.sent.at(-1)).toEqual({ type: 'threads', node: 'me', threads: [], deleted: [{ id: 't1', deletedAt: expect.any(Number) }] })

  const later = channel()
  feed.serve(later.channel)
  expect(later.sent[0]).toEqual({ type: 'threads', node: 'me', threads: [], deleted: [{ id: 't1', deletedAt: expect.any(Number) }] })
  feed.stop()
})

test('a deleted thread’s snapshots leave the folder’s repository, even one still being taken, and other threads’ stay', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'delete-repo-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
  const refs = () => git('for-each-ref', '--format=%(refname)', 'refs/meshd/').split('\n').filter(Boolean)
  git('init', '-q')
  writeFileSync(join(repo, 'a.txt'), 'a')
  const { threads } = await setUp(new Checkpoints())
  const done = (id: string) => vi.waitFor(() => expect(threads.meta(id)?.lastTurn).toBe('completed'), 5_000)
  threads.create({ ...request, cwd: repo }, 'phone')
  threads.create({ ...request, threadId: 't2', cwd: repo }, 'phone')
  await Promise.all([done('t1'), done('t2')])
  expect(refs()).toHaveLength(4)

  // Another turn has begun, and its first snapshot is under way
  threads.send({ threadId: 't1', turnId: crypto.randomUUID(), input: [{ type: 'text', text: 'more' }], mode: 'queue', basedOn: threads.meta('t1')!.headSeq, by: 'phone' })
  await threads.delete('t1')
  expect(refs()).toHaveLength(2)
  expect(await threads.diff('t2')).toEqual([])
})
