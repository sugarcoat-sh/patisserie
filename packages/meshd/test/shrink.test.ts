import { mkdtemp, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'vitest'
import type { ThreadMeta } from '@patisserie/core'

import { shrinkDatabase } from '../src/threads/database'
import { EventLog } from '../src/threads/event-log'
import { UsageLog } from '../src/threads/usage-log'

/* The database keeps the space of what's deleted, until it's asked to give it back (`data.clear`) */

test('the space deleted threads took is given back, with the logs open and going on', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'shrink-')), 'meshd.db')
  const [log, usage] = [new EventLog(path), new UsageLog(path)]
  const say = (id: string, times: number) => {
    let meta = { id, title: id, headSeq: log.threads().find((thread) => thread.id === id)?.headSeq ?? 0 } as ThreadMeta
    for (let i = 0; i < times; i++) ({ meta } = log.record(meta, { type: 'item.completed', turnId: 't', item: { id: `${i}`, kind: 'assistant_message', status: 'completed', text: 'x'.repeat(10_000) } }))
  }
  say('kept', 10)
  usage.turnEnded({ id: 'kept', harness: 'claude', title: 'kept' } as ThreadMeta, [
    { type: 'turn.started', turnId: 't', input: [], basedOn: 0, by: 'me', seq: 1, threadId: 'kept', ts: 1 },
    { type: 'turn.completed', turnId: 't', status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, seq: 2, threadId: 'kept', ts: 2 },
  ])
  const before = await usage.read()
  say('deleted', 500)
  log.deleteThread('deleted')
  expect((await stat(path)).size).toBeGreaterThan(4_000_000)

  expect(shrinkDatabase(path)).toBeGreaterThan(4_000_000)
  expect((await stat(path)).size).toBeLessThan(500_000)
  expect(log.since('kept', 0)).toHaveLength(10)
  // Clients pick up from the cursor they have
  expect(await usage.read()).toEqual(before)
  say('kept', 1)
  expect(log.since('kept', 0)).toHaveLength(11)
  expect(shrinkDatabase(path)).toBeLessThan(100_000)
})
