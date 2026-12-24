import { eventsChannel, RpcClient, THREADS_CHANNEL, USAGE_CHANNEL, type Api, type Envelope, type StreamMessage, type ThreadMeta, type ThreadsMessage, type UsageNews } from '@patisserie/core'
import { describe, expect, it, vi } from 'vitest'

import { pipe } from '../src/demo/memory'
import type { DemoServer } from '../src/demo/server'
import { cast } from '../src/demo/story'

/** Agents that take no time, so a test needn't wait for them to type */
const PACE = 10_000

/** What the app does with a server: calls it, follows its list and its threads */
function visit(server: DemoServer) {
  const channel = (label: string) => {
    const [here, there] = pipe(label)
    server.accept(there)
    return here
  }
  const threads = new Map<string, ThreadMeta>()
  channel(THREADS_CHANNEL).onmessage = (data) => {
    const message = JSON.parse(String(data)) as ThreadsMessage
    if (message.type !== 'threads') return
    for (const thread of message.threads) threads.set(thread.id, thread)
    for (const { id } of message.deleted ?? []) threads.delete(id)
  }
  const usage: UsageNews[] = []
  channel(USAGE_CHANNEL).onmessage = (data) => void usage.push(JSON.parse(String(data)))
  return {
    usage,
    rpc: new RpcClient<Api>(channel('control')),
    threads,
    follow(threadId: string, sinceSeq = 0) {
      const events: Envelope[] = []
      const stream = channel(eventsChannel(threadId))
      stream.onmessage = (data) => {
        const message = JSON.parse(String(data)) as StreamMessage
        if ('seq' in message) events.push(message)
      }
      void stream.send(JSON.stringify({ sinceSeq }))
      return events
    },
  }
}

const open = async () => {
  const { servers, first, start } = await cast({ workstation: 'a'.repeat(64), mac: 'b'.repeat(64) }, PACE)
  const [workstation, mac] = servers.map(({ server }) => visit(server))
  return { workstation: workstation!, mac: mac!, first, start }
}
const said = (events: Envelope[]) => events.flatMap((event) => (event.type === 'item.completed' && event.item.kind === 'assistant_message' ? [event.item.text] : []))

describe('the demo', () => {
  it('opens with its threads on two servers, some done, some at work and one waiting for the user', async () => {
    const { workstation, mac, first } = await open()
    await vi.waitFor(() => {
      expect(workstation.threads.size).toBe(6)
      expect(mac.threads.size).toBe(2)
      expect(workstation.threads.get('postgres')?.activity).toBe('awaiting_approval')
      expect(mac.threads.get('ios-archive')?.parent?.threadId).toBe('ios-release')
    })
    expect(workstation.threads.get('slow-checkout')?.activity).toBe('idle')
    expect(workstation.threads.has(first)).toBe(true)
  })

  it('says what’s used, and again as each turn ends', async () => {
    const { workstation, start } = await open()
    await vi.waitFor(() => expect(workstation.usage).toHaveLength(1))
    expect(workstation.usage[0]).toMatchObject({ limits: expect.arrayContaining([expect.objectContaining({ harness: 'claude' })]), turns: { all: true } })
    const before = workstation.usage[0]!.turns!.turns.length
    expect(before).toBeGreaterThan(10)
    start()
    await workstation.rpc.call('turn.send', { threadId: 'slow-checkout', turnId: 'more', input: [{ type: 'text', text: 'Thanks' }], basedOn: 0, mode: 'queue' })
    await vi.waitFor(() => expect(workstation.usage.at(-1)!.turns!.turns.map(({ turnId }) => turnId)).toContain('more'), { timeout: 5_000 })
  })

  it('numbers a thread’s events from one, and sends whoever comes back only the ones since', async () => {
    const { workstation } = await open()
    const all = workstation.follow('slow-checkout')
    await vi.waitFor(() => expect(all.length).toBeGreaterThan(5))
    expect(all.map(({ seq }) => seq)).toEqual(all.map((_, index) => index + 1))
    const since = workstation.follow('slow-checkout', 4)
    await vi.waitFor(() => expect(since).toHaveLength(all.length - 4))
    expect(since[0]!.seq).toBe(5)
  })

  it.each([['allow', true], ['deny', false]] as const)('asks before it pushes, and heeds the answer: %s', async (decision, pushes) => {
    const { workstation, first, start } = await open()
    const events = workstation.follow(first)
    start()
    const asked = await vi.waitFor(() => {
      const found = events.find((event) => event.type === 'approval.requested')
      expect(found).toBeDefined()
      return found!
    }, { timeout: 5_000 })
    await vi.waitFor(() => expect(workstation.threads.get(first)?.activity).toBe('awaiting_approval'))

    await workstation.rpc.call('approval.respond', { threadId: first, approvalId: asked.approvalId, decision })
    await vi.waitFor(() => expect(events.some((event) => event.type === 'turn.completed')).toBe(true), { timeout: 5_000 })
    const push = events.flatMap((event) => (event.type === 'item.completed' && event.item.id === asked.itemId ? [event.item] : []))[0]!
    expect(push.status).toBe(pushes ? 'completed' : 'failed')
    expect(said(events).at(-1)!.includes('Fixed and pushed')).toBe(pushes)
    // The turn's changes are there to look at either way
    const turnId = events.find((event) => event.type === 'turn.completed')!.turnId
    expect((await workstation.rpc.call('thread.diff', { threadId: first, turnId })).files.length).toBeGreaterThan(0)
  })

  it('takes an answer to its question', async () => {
    const { workstation } = await open()
    const events = workstation.follow('postgres')
    const asked = await vi.waitFor(() => {
      const found = events.find((event) => event.type === 'question.asked')
      expect(found).toBeDefined()
      return found!
    })
    const question = asked.questions[0]!
    await workstation.rpc.call('question.answer', { threadId: 'postgres', requestId: asked.requestId, answers: { [question.id]: [question.options![0]!.label] } })
    await vi.waitFor(() => expect(said(events).at(-1)).toContain(question.options![0]!.label))
    expect(workstation.threads.get('postgres')?.activity).toBe('idle')
  })

  it('starts a thread, answers it once however often it’s sent, and stops when told to', async () => {
    const { workstation } = await open()
    const input = [{ type: 'text' as const, text: 'What are you?' }]
    await workstation.rpc.call('spawn.thread', { threadId: 'mine', harness: 'claude', cwd: '/home/sam/code/larder', approval: 'risky', input })
    const events = workstation.follow('mine')
    const over = () => events.filter((event) => event.type === 'turn.completed')
    await vi.waitFor(() => expect(over()).toHaveLength(1), { timeout: 5_000 })
    expect(workstation.threads.get('mine')?.title).toBe('What are you?')

    const again = { threadId: 'mine', turnId: 'again', input, basedOn: 0, mode: 'queue' as const }
    await workstation.rpc.call('turn.send', again)
    await workstation.rpc.call('turn.send', again)
    await workstation.rpc.call('turn.interrupt', { threadId: 'mine' })
    await vi.waitFor(() => expect(over()).toHaveLength(2), { timeout: 5_000 })
    expect(over()[1]).toMatchObject({ turnId: 'again', status: 'interrupted' })
    expect(events.filter((event) => event.type === 'item.completed' && event.item.id === 'again')).toHaveLength(1)
  })

  it('says it doesn’t know a method it doesn’t act out, as an older server would', async () => {
    const { workstation } = await open()
    await expect(workstation.rpc.call('fs.read', { path: '/etc/passwd' })).rejects.toThrow('isn’t really there')
    await expect(workstation.rpc.call('mesh.nothing' as 'peer.ping')).rejects.toThrow()
  })
})
