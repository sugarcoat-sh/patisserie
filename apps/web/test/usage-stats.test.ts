import { describe, expect, it } from 'vitest'
import { computed, ref } from 'vue'

import type { TurnUsage, UsageTurns } from '@patisserie/core'

import type { UsageRecord } from '../src/services/messages'
import { UsageStats } from '../src/services/usage'

const turn = (turnId: string, at: number, extra: Partial<TurnUsage> = {}): TurnUsage => ({
  threadId: 't', turnId, title: 'T', at, durationMs: 1, status: 'completed', tools: 0, ...extra,
})

/** Server `a` keeps usage; `b` is from before it did. `answers` is what `a` says next, by `after` */
function setup(answers: (after: number) => UsageTurns | Error) {
  const server = (id: string, capabilities: string[]) => ({ id, name: id, state: 'connected', bridge: false, info: { capabilities } })
  const list = ref([server('a', ['usage']), server('b', [])])
  const servers = { workspaces: computed(() => list.value), get: (id: string) => list.value.find((entry) => entry.id === id) }
  const asked: number[] = []
  const connections = {
    rpc: async () => ({
      call: async (_method: string, { after = 0 }: { after?: number }) => {
        asked.push(after)
        const answer = answers(after)
        if (answer instanceof Error) throw answer
        return answer
      },
    }),
  }
  // What this device has seen: a turn on each server
  const device: UsageRecord[] = [{ ...turn('seen-a', 5), serverId: 'a' }, { ...turn('seen-b', 6), serverId: 'b' }]
  const messages = { usageRecords: (of: (serverId: string) => boolean) => device.filter(({ serverId }) => of(serverId)) }
  const usage = new UsageStats({ servers: servers as never, connections: connections as never, messages: messages as never })
  return { usage, asked }
}

const ids = (usage: UsageStats) => usage.records.value.map((record) => `${record.serverId}:${record.turnId}`)

describe('usage from servers', () => {
  it('counts each server’s own record, and what this device saw only for a server that can’t say', async () => {
    const { usage } = setup(() => ({ turns: [turn('x', 1), turn('y', 9)], cursor: 2 }))
    // Before any server has answered, this device's count stands in
    expect(ids(usage)).toEqual(['a:seen-a', 'b:seen-b'])
    await usage.refresh()
    expect(ids(usage)).toEqual(['a:x', 'b:seen-b', 'a:y'])
    expect(usage.fromDevice.value.map((server) => server.id)).toEqual(['b'])
  })

  it('picks up where the last answer left off, and starts again when the server has', async () => {
    let answers: Record<number, UsageTurns> = { 0: { turns: [turn('x', 1)], cursor: 1 }, 1: { turns: [turn('y', 2)], cursor: 2 } }
    const { usage, asked } = setup((after) => answers[after] ?? new Error(`asked after ${after}`))
    await usage.refresh()
    await usage.refresh()
    expect(asked).toEqual([0, 1])
    expect(ids(usage)).toEqual(['a:x', 'a:y', 'b:seen-b'])

    // Its state was reset: its cursor is behind ours
    answers = { 2: { turns: [], cursor: 0 }, 0: { turns: [turn('z', 3)], cursor: 1 } }
    await usage.refresh()
    expect(asked).toEqual([0, 1, 2, 0])
    expect(ids(usage)).toEqual(['a:z', 'b:seen-b'])
  })

  it('keeps what a server said when it can’t be reached, and asks each server once at a time', async () => {
    let up = true
    const { usage, asked } = setup(() => (up ? { turns: [turn('x', 1)], cursor: 1 } : new Error('No route')))
    await Promise.all([usage.refresh(), usage.refresh()])
    expect(asked).toEqual([0])
    up = false
    await usage.refresh()
    expect(ids(usage)).toEqual(['a:x', 'b:seen-b'])
    expect(usage.readings.value.a?.error).toBe('No route')
  })

  it('leaves this device’s count standing for a server that has never answered', async () => {
    const { usage } = setup(() => new Error('No route'))
    await usage.refresh()
    expect(ids(usage)).toEqual(['a:seen-a', 'b:seen-b'])
  })
})
